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
async function existingLink() {
  const rows = await db`select m.role, m.user_id, a.password from forge.memberships m
    join forge.organizations o on o.id=m.organization_id
    join auth."user" u on u.id=m.user_id
    join auth.account a on a.user_id=u.id
    where o.slug=${link.organizationSlug} and u.email=${link.email}`;
  expect(rows).toHaveLength(1);
  expect(rows[0].role).toBe("reader");
  return rows[0];
}
test("LSAC20 C24 - repeat link", async () => {
  const before = await existingLink();
  expect(provision(link)).toEqual([0, '{"status":"unchanged"}', ""]);
  expect(Bun.deepEquals(before, await existingLink())).toBe(true);
});
test("LSAC20 C25 - invalid requests", async () => {
  const before = await existingLink();
  expect(provision({ ...link, role: "owner" })).toEqual(failure("invalid_input"));
  expect(provision({ ...link, organizationSlug: "unknown" })).toEqual(
    failure("organization_not_found"),
  );
  expect(provision({ ...link, role: "admin" })).toEqual(failure("role_conflict"));
  expect(Bun.deepEquals(before, await existingLink())).toBe(true);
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
  expect(header).toMatch(/;\s*Secure(?:;|$)/i);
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
test("LSAC20 C5 - revoked, absent, forged and expired", async () => {
  const revoked = cookie;
  await enter();
  for (const value of [revoked, "", `${cookie}bad`]) {
    const res = await call(get, undefined, value);
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
  }
  expect((await (await call(get, undefined, cookie)).json()).user.id).toBe(id);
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
let calls = 0;
const operation = (org: string, action: string, body: object = {}, session = cookie) =>
  call(`/api/organizations/${org}/${action}`, body, session);
const north = crypto.randomUUID(),
  south = crypto.randomUUID();
test("LSAC20 C10 - unauthenticated and revoked writes", async () => {
  await stop();
  api = await createApi(env);
  api.app.use(
    async (
      req: import("node:http").IncomingMessage,
      res: import("node:http").ServerResponse,
      next: () => void,
    ) => {
      const match = req.url?.match(/^\/api\/organizations\/([a-z]+)\/(\w+)$/);
      if (!match) return next();
      const [, org, route] = match;
      const actions = new Map<string, string>([
        ["read", "read"],
        ["execute", "execute"],
        ["approve", "approve"],
        ["administer", "administer"],
        ["rename", "administer"],
        ["create", "administer"],
      ] as const);
      let text = "";
      for await (const part of req) text += part;
      const body = text ? JSON.parse(text) : {};
      const result = await api.authorize(req, org, actions.get(route), async (scope) => {
        calls++;
        if (route === "read") return body.id ? scope.findProject(body.id) : scope.listProjects();
        if (route === "rename") return scope.renameProject(body.id, body.slug);
        if (route === "create") return scope.createProject(body.slug);
        return { ok: true };
      });
      res.writeHead(result.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result.body));
    },
  );
  await api.app.listen(0, "127.0.0.1");
  base = await api.app.getUrl();
  await enter();
  const old = cookie;
  expect((await call(logout, {}, old)).status).toBe(200);
  for (const value of ["", old]) {
    const response = await operation("north", "create", { slug: "blocked" }, value);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: "unauthenticated" });
  }
  expect(calls).toBe(0);
  await enter();
});
test("reject unsafe cross-origin actions and GET mutations", async () => {
  const before = calls;
  const path = "/api/organizations/north/execute";
  expect((await call(path, {}, cookie, "https://evil.example")).status).toBe(403);
  expect((await call(path, undefined, cookie)).status).toBe(403);
  expect(calls).toBe(before);
});
test("LSAC20 C11 - hide nonmembership", async () => {
  for (const org of ["west", "missing"]) {
    const response = await operation(org, "read");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: "not_found" });
  }
});
test("LSAC20 C12 - scoped lists with duplicate slugs", async () => {
  expect(await (await operation("north", "read")).json()).toEqual([]);
  for (const [slug, key] of [
    ["north", north],
    ["south", south],
  ]) {
    await db`insert into forge.projects(id,organization_id,slug) select ${key},id,'app' from forge.organizations where slug=${slug}`;
    const response = await operation(slug, "read");
    expect(response.status).toBe(200);
    expect((await response.json()).map((row: { id: string }) => row.id)).toEqual([key]);
  }
});
async function role(org: string, value: string) {
  await db`update forge.memberships set role=${value} where organization_id=(select id from forge.organizations where slug=${org}) and user_id=${id}`;
}
test("LSAC20 C13 - hide foreign project even for dual admin", async () => {
  await role("south", "admin");
  expect((await (await operation("north", "read", { id: north })).json()).id).toBe(north);
  const response = await operation("north", "read", { id: south });
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ code: "not_found" });
});
test("LSAC20 C14 - foreign update affects zero rows", async () => {
  expect((await operation("north", "rename", { id: north, slug: "ok" })).status).toBe(200);
  expect((await operation("north", "rename", { id: south, slug: "wrong" })).status).toBe(404);
  expect((await db`select slug from forge.projects where id=${south}`)[0].slug).toBe("app");
  expect((await db`select slug from forge.projects where id=${north}`)[0].slug).toBe("ok");
});
test("LSAC20 C15 - create ignores foreign organization", async () => {
  const [{ organization_id }] =
    await db`select organization_id from forge.projects where id=${south}`;
  expect((await operation("north", "create", { slug: "new", organization_id })).status).toBe(200);
  const rows =
    await db`select o.slug from forge.projects p join forge.organizations o on p.organization_id=o.id where p.slug='new'`;
  expect(rows.map((row: { slug: string }) => row.slug)).toEqual(["north"]);
});
test("LSAC20 C16 - ignore forged actor and role", async () => {
  await role("south", "reader");
  expect(provision({ ...input, email: "other@example.org", organizationSlug: "south" })).toEqual(
    created,
  );
  const [{ user_id }] =
    await db`select id user_id from auth."user" where email='other@example.org'`;
  const res = await fetch(`${base}/api/organizations/south/administer`, {
    method: "POST",
    headers: { origin, cookie, role: "admin", "x-user-id": user_id },
    body: JSON.stringify({ user_id, role: "admin" }),
  });
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ code: "forbidden" });
});
test("LSAC20 C18 - unclassified operation fails closed", async () => {
  const before = calls;
  expect((await operation("north", "unknown")).status).toBe(403);
  expect(calls).toBe(before);
});
test("LSAC20 C19 - all twelve role decisions", async () => {
  for (const [value, statuses] of Object.entries({
    admin: [200, 200, 200, 200],
    operator: [200, 200, 200, 403],
    reader: [200, 403, 403, 403],
  })) {
    await role("north", value);
    for (const [index, action] of ["read", "execute", "approve", "administer"].entries()) {
      const before = calls;
      const res = await operation("north", action);
      expect(res.status).toBe(statuses[index]);
      expect(calls - before).toBe(statuses[index] === 200 ? 1 : 0);
    }
    if (value === "operator") expect((await operation("south", "approve")).status).toBe(403);
  }
});
test("LSAC20 C20 - denial before side effects", async () => {
  const before = calls;
  expect((await operation("north", "execute")).status).toBe(403);
  await role("north", "operator");
  expect((await operation("north", "rename", { id: north, slug: "wrong" })).status).toBe(403);
  expect(calls).toBe(before);
  expect((await db`select slug from forge.projects where id=${north}`)[0].slug).toBe("ok");
});
test("LSAC20 C17 - role change and revocation on same session", async () => {
  await role("south", "admin");
  expect((await operation("south", "administer")).status).toBe(200);
  await role("south", "reader");
  const denied = await operation("south", "administer");
  expect(denied.status).toBe(403);
  expect(await denied.json()).toEqual({ code: "forbidden" });
  await db`delete from forge.memberships where user_id=${id} and organization_id=(select id from forge.organizations where slug='south')`;
  const removed = await operation("south", "administer");
  expect(removed.status).toBe(404);
  expect(await removed.json()).toEqual({ code: "not_found" });
});
test("LSAC20 C21 - admin cannot write to unrelated tenant", async () => {
  await role("north", "admin");
  const count = async () =>
    (
      await db`select count(*) n from forge.projects p join forge.organizations o on o.id=p.organization_id where o.slug='south'`
    )[0].n;
  const before = await count();
  expect((await operation("south", "create", { slug: "blocked" })).status).toBe(404);
  expect(await count()).toBe(before);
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
