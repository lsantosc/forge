#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { slug, uuid } from "@forge/contracts";
import { z } from "zod";

type Profile = { endpoint: string; org: string; cookie: string; expiresAt: number };
type Command = "init" | "run" | "status" | "logs" | "approve" | "cancel";
class CliError extends Error {
  constructor(readonly code: string, readonly exitCode: number) {
    super(code);
  }
}
const fail = (code: string, exitCode: number): never => {
  throw new CliError(code, exitCode);
};
const inputError = () => fail("invalid_input", 2);
const runStatus = z.enum(["queued", "running", "awaiting_approval", "succeeded", "failed", "cancelled"]);
const runResponse = z.strictObject({ id: uuid, status: runStatus });
const configResponse = z.strictObject({ defaultRepositoryId: uuid.nullable() });
const logsResponse = z.strictObject({ items: z.array(z.strictObject({ sequence: z.number().int().nonnegative(), text: z.string() })) });
const authInput = z.strictObject({ email: z.email(), password: z.string().min(1) });
const profileSchema = z.strictObject({ endpoint: z.url(), org: slug, cookie: z.string().min(1), expiresAt: z.number().int().positive() });

function argumentsFor(argv: string[]) {
  let json = false;
  const args: string[] = [];
  for (const arg of argv) {
    if (arg === "--json" && !json) json = true;
    else args.push(arg);
  }
  const [command, ...values] = args;
  const counts: Record<Command, number> = { init: 4, run: 2, status: 1, logs: 1, approve: 2, cancel: 1 };
  if (!command || !(command in counts) || values.length !== counts[command as Command]) inputError();
  const typedCommand = command as Command;
  if (typedCommand === "init") {
    if (values[0] !== "--endpoint" || values[2] !== "--org") inputError();
    let endpoint: URL;
    try {
      endpoint = new URL(values[1]!);
    } catch {
      return inputError();
    }
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
    if (
      !["https:", ...(loopback ? ["http:"] : [])].includes(endpoint.protocol) ||
      endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash ||
      !slug.safeParse(values[3]).success
    ) inputError();
    return { json, command: typedCommand, endpoint: endpoint.origin, org: values[3]! };
  }
  if (values.some((value) => value.startsWith("-"))) inputError();
  if (typedCommand === "run") {
    if (!uuid.safeParse(values[0]).success || !uuid.safeParse(values[1]).success) inputError();
  } else if (values.some((value) => !uuid.safeParse(value).success)) inputError();
  return { json, command: typedCommand, values };
}

function profilePath() {
  return join(homedir(), ".config", "forge", "session.json");
}

async function secureProfilePath(create: boolean) {
  const path = profilePath();
  const configDirectory = join(homedir(), ".config");
  const directory = dirname(path);
  if (create) await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  const configInfo = await lstat(configDirectory).catch(() => undefined);
  if (!configInfo && !create) return path;
  if (!configInfo || configInfo.isSymbolicLink() || !configInfo.isDirectory()) fail("unsafe_profile", 3);
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(directory).catch(() => undefined);
  if (!directoryInfo && !create) return path;
  if (!directoryInfo || directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory() || (directoryInfo.mode & 0o777) !== 0o700)
    fail("unsafe_profile", 3);
  const profileInfo = await lstat(path).catch(() => undefined);
  if (profileInfo && (profileInfo.isSymbolicLink() || !profileInfo.isFile() || (profileInfo.mode & 0o777) !== 0o600))
    fail("unsafe_profile", 3);
  return path;
}

async function writeProfile(profile: Profile) {
  const path = await secureProfilePath(true);
  const temporary = join(dirname(path), `.session.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(profile));
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, path);
    await chmod(path, 0o600);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readProfile() {
  const path = await secureProfilePath(false);
  let profile: Profile;
  try {
    profile = profileSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch {
    fail("unauthenticated", 3);
  }
  if (profile!.expiresAt <= Date.now()) {
    await rm(path, { force: true });
    fail("unauthenticated", 3);
  }
  return profile!;
}

function cookieFrom(response: Response, endpoint: string) {
  const cookies = response.headers.getSetCookie();
  const raw = cookies.find((value) => /(?:^|;\s*)max-age=/i.test(value) || /(?:^|;\s*)expires=/i.test(value));
  if (!raw) fail("unauthenticated", 3);
  const [pair, ...attributes] = raw!.split(";");
  const cookieName = pair?.split("=", 1)[0];
  const expectedName = new URL(endpoint).protocol === "https:"
    ? "__Secure-better-auth.session_token"
    : "better-auth.session_token";
  if (cookieName !== expectedName) fail("unauthenticated", 3);
  const maxAge = attributes.find((value) => /^\s*max-age=/i.test(value));
  const expires = attributes.find((value) => /^\s*expires=/i.test(value));
  const expiresAt = maxAge
    ? Date.now() + Number(maxAge.split("=")[1]) * 1000
    : Date.parse(expires!.slice(expires!.indexOf("=") + 1));
  if (!pair || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) fail("unauthenticated", 3);
  return { cookie: pair.trim(), expiresAt };
}

function safeErrorCode(value: unknown) {
  if (typeof value !== "object" || value === null || !("code" in value) || typeof value.code !== "string") return undefined;
  return value.code;
}

async function request(profile: Profile, path: string, method = "GET", body?: unknown, key?: string) {
  let response: Response;
  try {
    response = await fetch(`${profile.endpoint}/api/organizations/${profile.org}${path}`, {
      method,
      headers: {
        Cookie: profile.cookie,
        ...(body === undefined ? {} : { "Content-Type": "application/json", Origin: profile.endpoint }),
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
      redirect: "manual",
    });
  } catch {
    fail(method === "GET" ? "unavailable" : "outcome_unknown", 5);
  }
  const status = response!.status;
  if (status === 401) {
    await rm(profilePath(), { force: true }).catch(() => undefined);
    fail("unauthenticated", 3);
  }
  if (status === 403) fail("forbidden", 3);
  if (status === 400) fail("invalid_input", 4);
  if (status === 409) fail("conflict", 4);
  if (status === 429) fail("rate_limited", 5);
  if (status >= 500) fail(method === "GET" ? "unavailable" : "outcome_unknown", 5);
  let responseBody: unknown;
  try {
    responseBody = await response!.json();
  } catch {
    fail(method === "GET" ? "unavailable" : "outcome_unknown", 5);
  }
  if (status === 404) {
    if (safeErrorCode(responseBody) === "not_found") fail("not_found", 4);
    fail("unavailable", 5);
  }
  if (!response!.ok) fail("unavailable", 5);
  return responseBody;
}

function textOutput(value: unknown) {
  return formatRun(value);
}

function formatRun(value: unknown, expectedId?: string) {
  const parsed = runResponse.safeParse(value);
  if (parsed.success === false) return fail("unavailable", 5);
  if (expectedId && parsed.data.id.toLowerCase() !== expectedId.toLowerCase()) fail("unavailable", 5);
  return `${parsed.data.id} ${parsed.data.status}`;
}

function jsonRun(value: unknown, expectedId?: string) {
  const parsed = runResponse.safeParse(value);
  if (parsed.success === false) return fail("unavailable", 5);
  if (expectedId && parsed.data.id.toLowerCase() !== expectedId.toLowerCase()) fail("unavailable", 5);
  return parsed.data;
}

async function execute(args: ReturnType<typeof argumentsFor>) {
  if (args.command === "init") {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 16_384) inputError();
      chunks.push(chunk);
    }
    let credentials: z.infer<typeof authInput>;
    try {
      credentials = authInput.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      inputError();
    }
    let response: Response;
    try {
      response = await fetch(`${args.endpoint}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: args.endpoint },
        body: JSON.stringify(credentials!),
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      fail("unavailable", 5);
    }
    if (response!.status === 401) fail("unauthenticated", 3);
    if (response!.status === 403) fail("forbidden", 3);
    if (response!.status === 429) fail("rate_limited", 5);
    if (response!.status >= 500 || response!.status === 404 || response!.status >= 300 && response!.status < 400)
      fail("unavailable", 5);
    if (response!.status === 400) fail("invalid_input", 4);
    if (!response!.ok) fail("unauthenticated", 3);
    const { cookie, expiresAt } = cookieFrom(response!, args.endpoint);
    await writeProfile({ endpoint: args.endpoint, org: args.org, cookie, expiresAt });
    return args.json ? { org: args.org } : args.org;
  }
  const profile = await readProfile();
  if (args.command === "run") {
    const [project, task] = args.values;
    const configuration = configResponse.parse(await request(profile, `/projects/${project}/configuration`));
    if (!configuration.defaultRepositoryId) fail("missing_repository", 4);
    const value = await request(profile, `/projects/${project}/tasks/${task}/runs`, "POST", {
      repositoryId: configuration.defaultRepositoryId,
      workflow: "default",
    }, randomUUID());
    return args.json ? jsonRun(value) : textOutput(value);
  }
  const [runId, approvalId] = args.values;
  if (args.command === "status") {
    const value = await request(profile, `/runs/${runId}`);
    return args.json ? jsonRun(value, runId) : formatRun(value, runId);
  }
  if (args.command === "logs") {
    const value = logsResponse.parse(await request(profile, `/runs/${runId}/logs`));
    const items = value.items.slice().sort((left, right) => left.sequence - right.sequence);
    return args.json ? { items } : items.map((item) => item.text).join("\n");
  }
  const path = args.command === "approve" ? `/runs/${runId}/approvals/${approvalId}/approve` : `/runs/${runId}/cancel`;
  const value = await request(profile, path, "POST", {});
  return args.json ? jsonRun(value, runId) : formatRun(value, runId);
}

if (import.meta.main) {
  try {
    const result = await execute(argumentsFor(process.argv.slice(2)));
    const output = typeof result === "string" ? result : JSON.stringify(result);
    if (output) process.stdout.write(`${output}\n`);
  } catch (error) {
    const code = error instanceof CliError ? error.code : "unavailable";
    const exitCode = error instanceof CliError ? error.exitCode : 5;
    process.stderr.write(`${JSON.stringify({ code })}\n`);
    process.exitCode = exitCode;
  }
}
