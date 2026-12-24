import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function environment(handler: (request: Request) => Response | Promise<Response>) {
  const home = await mkdtemp(join(tmpdir(), "forge-cli-"));
  roots.push(home);
  const server = Bun.serve({ port: 0, fetch: handler });
  servers.push(server);
  return { home, endpoint: `http://127.0.0.1:${server.port}` };
}

function json(value: unknown, status = 200) {
  return Response.json(value, status === 200 ? {} : { status });
}

async function invoke(home: string, args: string[], input?: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "forge.ts"), ...args], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home },
    stdin: input === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (input !== undefined) {
    child.stdin.write(input);
    child.stdin.end();
  }
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
  ]);
  return { exitCode, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
}

async function initialized(handler: (request: Request) => Response | Promise<Response>) {
  const context = await environment((request) => {
    if (new URL(request.url).pathname === "/api/auth/sign-in/email")
      return Response.json({ token: "hidden" }, { headers: { "Set-Cookie": "better-auth.session_token=mock-cookie; Max-Age=3600; Path=/" } });
    return handler(request);
  });
  const result = await invoke(context.home, ["init", "--endpoint", context.endpoint, "--org", "forge"], JSON.stringify({ email: "user@example.test", password: "mock-password" }));
  expect(result.exitCode).toBe(0);
  return context;
}

const runId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const taskId = "33333333-3333-4333-8333-333333333333";
const repositoryId = "44444444-4444-4444-8444-444444444444";
const approvalId = "55555555-5555-4555-8555-555555555555";

test("init writes a private profile and prints only the organization slug", async () => {
  const context = await environment((request) => {
    expect(new URL(request.url).pathname).toBe("/api/auth/sign-in/email");
    return Response.json({ token: "ignored" }, { headers: { "Set-Cookie": "better-auth.session_token=mock-cookie; Max-Age=3600; Path=/" } });
  });
  const result = await invoke(context.home, ["init", "--endpoint", context.endpoint, "--org", "forge"], JSON.stringify({ email: "user@example.test", password: "mock-password" }));
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("forge\n");
  const directory = await stat(join(context.home, ".config/forge"));
  const profile = await stat(join(context.home, ".config/forge/session.json"));
  expect(directory.mode & 0o777).toBe(0o700);
  expect(profile.mode & 0o777).toBe(0o600);
});

test("init rejects invalid input before making a request", async () => {
  let calls = 0;
  const context = await environment(() => {
    calls++;
    return json({});
  });
  for (const args of [
    ["init", "--endpoint", "https://user:pass@example.test/path", "--org", "forge"],
    ["--unknown", "status", runId],
  ]) {
    const result = await invoke(context.home, args, "{}");
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("invalid_input");
  }
  expect(calls).toBe(0);
  const invalidUuid = await invoke(context.home, ["status", "not-a-uuid"]);
  expect(invalidUuid.exitCode).toBe(2);
  expect(invalidUuid.stderr.toString()).toContain("invalid_input");
});

test("failed init preserves the previous profile", async () => {
  let loginCount = 0;
  const context = await environment(() => {
    loginCount++;
    return loginCount === 1
      ? Response.json({ token: "ignored" }, { headers: { "Set-Cookie": "better-auth.session_token=mock-cookie; Max-Age=3600; Path=/" } })
      : json({ code: "unavailable" }, 503);
  });
  const initial = await invoke(context.home, ["init", "--endpoint", context.endpoint, "--org", "forge"], JSON.stringify({ email: "user@example.test", password: "mock-password" }));
  expect(initial.exitCode).toBe(0);
  const path = join(context.home, ".config/forge/session.json");
  const previous = await readFile(path, "utf8");
  const result = await invoke(context.home, ["init", "--endpoint", context.endpoint, "--org", "other"], JSON.stringify({ email: "user@example.test", password: "mock-password" }));
  expect(result.exitCode).toBe(5);
  expect(await readFile(path, "utf8")).toBe(previous);
});

test("reports unauthenticated and forbidden responses", async () => {
  const unauthenticated = await environment(() => json({ code: "unauthenticated" }, 401));
  const missing = await invoke(unauthenticated.home, ["status", runId]);
  expect(missing.exitCode).toBe(3);
  expect(missing.stderr.toString()).toContain("unauthenticated");
  const expired = await initialized(() => json({ code: "unauthenticated" }, 401));
  const expiredResult = await invoke(expired.home, ["status", runId]);
  expect(expiredResult.exitCode).toBe(3);
  expect(await Bun.file(join(expired.home, ".config/forge/session.json")).exists()).toBe(false);
  const forbidden = await initialized(() => json({ code: "forbidden" }, 403));
  const denied = await invoke(forbidden.home, ["status", runId]);
  expect(denied.exitCode).toBe(3);
  expect(denied.stderr.toString()).toContain("forbidden");
  const deniedInit = await environment(() => json({ code: "forbidden" }, 403));
  const initResult = await invoke(deniedInit.home, ["init", "--endpoint", deniedInit.endpoint, "--org", "forge"], JSON.stringify({ email: "user@example.test", password: "mock-password" }));
  expect(initResult.exitCode).toBe(3);
  expect(initResult.stderr.toString()).toContain("forbidden");
});

test("redacts server-echoed credentials from both output streams", async () => {
  const context = await initialized(() => json({ code: "unauthenticated", detail: "mock-cookie mock-password" }, 401));
  const result = await invoke(context.home, ["status", runId]);
  expect(`${result.stdout}${result.stderr}`).not.toContain("mock-cookie");
  expect(`${result.stdout}${result.stderr}`).not.toContain("mock-password");
  expect(result.exitCode).toBe(3);
});

test("run uses the default repository and rejects a missing default before POST", async () => {
  let postCount = 0;
  let key = "";
  let requestBody: unknown;
  const context = await initialized(async (request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/configuration")) return json({ defaultRepositoryId: repositoryId });
    postCount++;
    key = request.headers.get("Idempotency-Key") ?? "";
    requestBody = await request.json();
    return json({ id: runId, status: "queued" }, 201);
  });
  const result = await invoke(context.home, ["run", projectId, taskId]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe(`${runId} queued\n`);
  expect(requestBody).toEqual({ repositoryId, workflow: "default" });
  expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(postCount).toBe(1);
  let missingPosts = 0;
  const missing = await initialized((request) => {
    if (request.method === "POST") missingPosts++;
    return new URL(request.url).pathname.endsWith("/configuration") ? json({ defaultRepositoryId: null }) : json({});
  });
  const rejected = await invoke(missing.home, ["run", projectId, taskId]);
  expect(rejected.exitCode).toBe(4);
  expect(rejected.stderr.toString()).toContain("missing_repository");
  expect(missingPosts).toBe(0);
});

test("status prints the validated run response", async () => {
  let status = "queued";
  let responseId = runId;
  let path = "";
  const context = await initialized((request) => {
    path = new URL(request.url).pathname;
    return json({ id: responseId, status });
  });
  for (status of ["queued", "running", "awaiting_approval", "succeeded", "failed", "cancelled"]) {
    const result = await invoke(context.home, ["status", runId]);
    expect(result.stdout.toString()).toBe(`${runId} ${status}\n`);
    expect(path).toBe(`/api/organizations/forge/runs/${runId}`);
  }
  responseId = "invalid-id";
  const invalid = await invoke(context.home, ["status", runId]);
  expect(invalid.exitCode).toBe(5);
  expect(invalid.stdout.toString()).toBe("");
  responseId = "66666666-6666-4666-8666-666666666666";
  const mismatched = await invoke(context.home, ["status", runId]);
  expect(mismatched.exitCode).toBe(5);
  expect(mismatched.stdout.toString()).toBe("");
});

test("logs prints sorted lines and handles an empty list", async () => {
  let items = [{ sequence: 2, text: "second" }, { sequence: 1, text: "first" }];
  let path = "";
  const context = await initialized((request) => {
    path = new URL(request.url).pathname;
    return json({ items });
  });
  const result = await invoke(context.home, ["logs", runId]);
  expect(path).toBe(`/api/organizations/forge/runs/${runId}/logs`);
  expect(result.stdout.toString()).toBe("first\nsecond\n");
  items = [];
  const empty = await invoke(context.home, ["logs", runId]);
  expect(empty.stdout.toString()).toBe("");
  items = [{ sequence: 1, text: 42 as unknown as string }];
  const invalid = await invoke(context.home, ["logs", runId]);
  expect(invalid.exitCode).toBe(5);
  expect(invalid.stdout.toString()).toBe("");
});

test("approve posts the approval and prints the response", async () => {
  let path = "";
  let method = "";
  let body: unknown;
  let responseId = runId;
  const context = await initialized(async (request) => {
    path = new URL(request.url).pathname;
    method = request.method;
    body = await request.json();
    return json({ id: responseId, status: "succeeded" });
  });
  const result = await invoke(context.home, ["approve", runId, approvalId]);
  expect(path).toBe(`/api/organizations/forge/runs/${runId}/approvals/${approvalId}/approve`);
  expect(method).toBe("POST");
  expect(body).toEqual({});
  expect(result.stdout.toString()).toBe(`${runId} succeeded\n`);
  responseId = "invalid-id";
  const invalid = await invoke(context.home, ["approve", runId, approvalId]);
  expect(invalid.exitCode).toBe(5);
  expect(invalid.stdout.toString()).toBe("");
  responseId = "66666666-6666-4666-8666-666666666666";
  const mismatched = await invoke(context.home, ["approve", runId, approvalId]);
  expect(mismatched.exitCode).toBe(5);
  expect(mismatched.stdout.toString()).toBe("");
});

test("cancel prints the response", async () => {
  let method = "";
  let path = "";
  let body: unknown;
  let responseId = runId;
  const context = await initialized(async (request) => {
    method = request.method;
    path = new URL(request.url).pathname;
    body = await request.json();
    return json({ id: responseId, status: "cancelled" });
  });
  const result = await invoke(context.home, ["cancel", runId]);
  expect(result.stdout.toString()).toBe(`${runId} cancelled\n`);
  expect(method).toBe("POST");
  expect(path).toBe(`/api/organizations/forge/runs/${runId}/cancel`);
  expect(body).toEqual({});
  responseId = "invalid-id";
  const invalid = await invoke(context.home, ["cancel", runId]);
  expect(invalid.exitCode).toBe(5);
  expect(invalid.stdout.toString()).toBe("");
  responseId = "66666666-6666-4666-8666-666666666666";
  const mismatched = await invoke(context.home, ["cancel", runId]);
  expect(mismatched.exitCode).toBe(5);
  expect(mismatched.stdout.toString()).toBe("");
});

test("emits JSON and maps API errors to stable exit codes", async () => {
  const context = await initialized(() => json({ id: runId, status: "queued" }));
  const result = await invoke(context.home, ["--json", "status", runId]);
  expect(result.stdout.toString()).toBe(`${JSON.stringify({ id: runId, status: "queued" })}\n`);
  const missingRoute = await initialized(() => new Response("Not Found", { status: 404 }));
  const unavailable = await invoke(missingRoute.home, ["status", runId, "--json"]);
  expect(unavailable.exitCode).toBe(5);
  expect(unavailable.stdout.toString()).toBe("");
  expect(unavailable.stderr.toString()).toContain("unavailable");
  for (const [status, code] of [[400, "invalid_input"], [404, "not_found"], [409, "conflict"]] as const) {
    const failed = await initialized(() => json({ code: status === 404 ? "not_found" : "specific_error" }, status));
    const result = await invoke(failed.home, ["--json", "status", runId]);
    expect(result.exitCode).toBe(4);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toBe(`${JSON.stringify({ code })}\n`);
  }
  const invalidInit = await environment(() => json({ code: "invalid_input" }, 400));
  const badInput = await invoke(invalidInit.home, ["init", "--endpoint", invalidInit.endpoint, "--org", "forge"], JSON.stringify({ email: "user@example.test", password: "mock-password" }));
  expect(badInput.exitCode).toBe(4);
  expect(badInput.stderr.toString()).toBe(`${JSON.stringify({ code: "invalid_input" })}\n`);
});

test("handles timeout, throttling, server errors, and truncated responses", async () => {
  const limited = await initialized(() => new Response("{", { status: 429, headers: { "Content-Type": "application/json" } }));
  const rate = await invoke(limited.home, ["status", runId]);
  expect(rate.exitCode).toBe(5);
  expect(rate.stderr.toString()).toContain("rate_limited");
  const serverFailure = await initialized(() => json({ code: "internal_error" }, 503));
  const failedWrite = await invoke(serverFailure.home, ["cancel", runId]);
  expect(failedWrite.exitCode).toBe(5);
  expect(failedWrite.stderr.toString()).toContain("outcome_unknown");
  const truncated = await initialized(() => new Response("{", { headers: { "Content-Type": "application/json" } }));
  const partial = await invoke(truncated.home, ["status", runId]);
  expect(partial.exitCode).toBe(5);
  expect(partial.stdout.toString()).toBe("");
  expect(partial.stderr.toString()).toContain("unavailable");
  const timedOut = await initialized(() => new Promise<Response>(() => {}));
  const timeout = await invoke(timedOut.home, ["cancel", runId]);
  expect(timeout.exitCode).toBe(5);
  expect(timeout.stdout.toString()).toBe("");
  expect(timeout.stderr.toString()).toContain("outcome_unknown");
});

test("rejects an expired profile before making a request", async () => {
  let calls = 0;
  const context = await environment(() => {
    calls++;
    return json({});
  });
  const directory = join(context.home, ".config/forge");
  await Bun.write(join(directory, "session.json"), JSON.stringify({ endpoint: context.endpoint, org: "forge", cookie: "old", expiresAt: 1 }));
  await chmod(directory, 0o700);
  await chmod(join(directory, "session.json"), 0o600);
  const result = await invoke(context.home, ["status", runId]);
  expect(result.exitCode).toBe(3);
  expect(result.stderr.toString()).toContain("unauthenticated");
  expect(calls).toBe(0);
});
