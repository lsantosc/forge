import { afterAll, beforeAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { createApi } from "./server.js";

const url = process.env.TEST_DATABASE_URL ?? "";
const name = process.env.FORGE_TEST_DB;
if (!name || !/^forge_test_[a-f0-9]{32}$/.test(name) || new URL(url).pathname !== `/${name}`)
  throw Error("Use bun run test:db");
const db = new SQL(url);
const origin = "https://forge.example.org";
const env = {
  ...process.env,
  DATABASE_URL: url,
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
  PORT: "0",
};
const credentials = { email: "member@example.org", password: crypto.randomUUID() };
const input = { ...credentials, name: "Member", organizationSlug: "north", role: "admin" };
const link = { email: credentials.email, organizationSlug: "south", role: "reader" };
const logs: string[] = [];
function execute(file: string, body: unknown, settings = env) {
  const result = Bun.spawnSync([process.execPath, `${import.meta.dir}/dist/${file}.js`], {
    env: settings,
    stdin: Buffer.from(JSON.stringify(body)),
  });
  const out = result.stdout.toString().trim(),
    err = result.stderr.toString().trim();
  logs.push(out, err);
  return [result.exitCode, out, err];
}
const provision = (data: unknown) => execute("provision", data);
const created = [0, '{"status":"created"}', ""];
const failure = (code: string) => [2, "", JSON.stringify({ code })];
beforeAll(async () => {
  await db`insert into forge.organizations(slug) values ('north'),('south'),('west')`;
});
afterAll(async () => {
  await stop();
  await db.close();
});
test("LSAC20 C23 - provision and link existing account", async () => {
  expect(provision(input)).toEqual(created);
  expect(provision(link)).toEqual(created);
  const rows =
    await db`select user_id, role from forge.memberships join auth."user" u on u.id=user_id where email=${input.email} order by role`;
  expect(rows.map((r: { role: string }) => r.role)).toEqual(["admin", "reader"]);
  expect(rows[0].user_id).toBe(rows[1].user_id);
});
test("LSAC20 C24 - repeat link", () => {
  expect(provision(link)).toEqual([0, '{"status":"unchanged"}', ""]);
});
test("LSAC20 C25 - invalid requests", () => {
  expect(provision({ ...link, role: "owner" })).toEqual(failure("invalid_input"));
  expect(provision({ ...link, organizationSlug: "unknown" })).toEqual(
    failure("organization_not_found"),
  );
  expect(provision({ ...link, role: "admin" })).toEqual(failure("role_conflict"));
});
test("LSAC20 C26 - rollback failed membership", async () => {
  const email = "rollback@example.org";
  await db`alter table forge.memberships add constraint simulated_failure check (false) not valid`;
  try {
    expect(provision({ ...input, email })).toEqual([1, "", '{"code":"provision_failed"}']);
    expect(await db`select id from auth."user" where email=${email}`).toHaveLength(0);
  } finally {
    await db`alter table forge.memberships drop constraint simulated_failure`;
  }
});
test("LSAC20 C8 - fail closed", () => {
  for (const key of ["BETTER_AUTH_SECRET", "DATABASE_URL", "BETTER_AUTH_URL"])
    expect(execute("index", {}, { ...env, [key]: "" })).toEqual([1, "", "api startup failed"]);
});

let api: Awaited<ReturnType<typeof createApi>>;
let base: string, cookie: string, id: string;
async function stop() {
  if (api) await api.close();
}
async function start() {
  api = await createApi(env);
  await api.app.listen(0, "127.0.0.1");
  base = await api.app.getUrl();
}
const call = (path: string, body?: unknown, session = "", source = origin) =>
  fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      origin: source,
      ...(session ? { cookie: session } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
const login = "/api/auth/sign-in/email",
  logout = "/api/auth/sign-out",
  get = "/api/auth/get-session";
async function enter() {
  const response = await call(login, credentials);
  expect(response.status).toBe(200);
  const header = response.headers.get("set-cookie") ?? "";
  expect(header).toMatch(/HttpOnly/i);
  expect(header).toMatch(/Secure/i);
  expect(header).toMatch(/SameSite=Lax/i);
  cookie = header.split(";")[0];
  id = (await response.json()).user.id;
  expect(id).toBeString();
}
test("LSAC20 C1 - secure login", async () => {
  await start();
  await enter();
});
test("LSAC20 C2 - restart", async () => {
  await stop();
  await start();
  const res = await call(get, undefined, cookie);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect((await res.json()).user.id).toBe(id);
});
test("LSAC20 C3 - indistinguishable bad credentials", async () => {
  const codes = [];
  for (const email of [credentials.email, "absent@example.org"]) {
    const res = await call(login, { email, password: "wrong-password" });
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    codes.push((await res.json()).code);
  }
  expect(codes[0]).toBeString();
  expect(codes[1]).toBe(codes[0]);
  expect((await call(login, {})).status).toBe(400);
});
test("LSAC20 C6 - untrusted origin", async () => {
  for (const path of [login, logout])
    expect(
      (await call(path, path === login ? credentials : {}, cookie, "https://evil.example")).status,
    ).toBe(403);
});
test("LSAC20 C27 - no public registration", async () => {
  expect((await call("/api/auth/sign-up/email", input)).status).toBe(404);
});
test("LSAC20 C22 - no test endpoints", async () => {
  expect((await call("/api/organizations/north/read", {}, cookie)).status).toBe(404);
});
test("LSAC20 C4 - revoke", async () => {
  const res = await call(logout, {}, cookie);
  expect(res.status).toBe(200);
  expect((await res.json()).success).toBe(true);
  expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
});
const revoked = () => cookie;
test("LSAC20 C5 - revoked, absent, forged and expired", async () => {
  for (const value of [revoked(), "", `${cookie}bad`]) {
    const res = await call(get, undefined, value);
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
  }
  await enter();
  await db`update auth.session set expires_at=now()-interval '1 day' where user_id=${id}`;
  const res = await call(get, undefined, cookie);
  expect(res.status).toBe(200);
  expect(await res.json()).toBeNull();
});

test("LSAC20 C9 - compiled API, CLI and artifacts redact secrets", async () => {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/dist/index.js`], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  const previous = base;
  let token = "",
    header = "";
  try {
    const startup = new TextDecoder().decode((await reader.read()).value);
    logs.push(startup);
    expect(startup).toMatch(/^api listening http:\/\/127\.0\.0\.1:\d+/);
    base = startup.trim().split(" ")[2];
    const res = await call(login, credentials);
    expect(res.status).toBe(200);
    header = (res.headers.get("set-cookie") ?? "").split(";")[0];
    token = (await res.json()).token;
    expect((await call(get, undefined, header)).status).toBe(200);
    expect(
      (await call(login, { ...credentials, password: `${credentials.password}!` })).status,
    ).toBe(401);
    expect((await call(logout, {}, header)).status).toBe(200);
  } finally {
    base = previous;
    child.kill();
    await child.exited;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      logs.push(new TextDecoder().decode(part.value));
    }
    logs.push(await new Response(child.stderr).text());
  }
  const [{ password }] = await db`select password from auth.account where user_id=${id}`;
  expect(password).not.toBe(credentials.password);
  const files = Bun.spawnSync(["git", "ls-files", "-z"]);
  expect(files.exitCode).toBe(0);
  const secrets = [credentials.password, password, token, header, env.BETTER_AUTH_SECRET, url];
  const sensitive = (str: string) => secrets.some((secret) => str.includes(secret));
  expect(sensitive(logs.join("\n"))).toBe(false);
  for (const file of files.stdout.toString().split("\0").filter(Boolean)) {
    expect(sensitive(await Bun.file(file).text())).toBe(false);
  }
});
test("LSAC20 C7 - throttle each public route", async () => {
  for (const path of [login, get, logout]) {
    let status = 0;
    for (let n = 0; n <= 100 && status !== 429; n++) {
      const res = await call(path, path === get ? undefined : {});
      status = res.status;
      await res.text();
    }
    expect(status).toBe(429);
  }
});
