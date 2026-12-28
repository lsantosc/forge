import { beforeAll, afterAll, test, expect, spyOn } from "bun:test";
import { SQL } from "bun";
import { createApi } from "./server.js";

const url = process.env.TEST_DATABASE_URL ?? "";
if (
  !/^forge_test_[a-f0-9]{32}$/.test(process.env.FORGE_TEST_DB ?? "") ||
  new URL(url).pathname !== `/${process.env.FORGE_TEST_DB}`
)
  throw Error("Use bun run test:db");
import { generateKeyPairSync, createHmac, verify } from "node:crypto";
import { drizzle } from "drizzle-orm/bun-sql";
import { readGithubMetadata } from "./github.js";
import { mockGithub, link } from "./github-mock.test.js";
const keys = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const first = keys(),
  second = keys();
const pem = (k: typeof first) => String(k.privateKey.export({ type: "pkcs8", format: "pem" }));
const db = new SQL(url),
  origin = "https://github-test.example.org";
const secret = crypto.randomUUID(),
  old = crypto.randomUUID();
const env: NodeJS.ProcessEnv = {
  ...process.env,
  DATABASE_URL: url,
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
  GITHUB_APP_ID: "8",
  GITHUB_APP_PRIVATE_KEY: pem(first),
  GITHUB_WEBHOOK_SECRET: secret,
  GITHUB_WEBHOOK_SECRET_PREVIOUS: old,
};
let api: Awaited<ReturnType<typeof createApi>>,
  base: string,
  cookie: string,
  org: string,
  other: string,
  one: string,
  two: string,
  foreign: string;
const credentials = {
  email: "github@example.org",
  password: crypto.randomUUID(),
};
beforeAll(async () => {
  [{ id: org }, { id: other }] =
    await db`insert into forge.organizations(slug) values('github'),('external') returning id`;
  for (const organizationSlug of ["github", "external"]) {
    const result = Bun.spawnSync([process.execPath, import.meta.dir + "/dist/provision.js"], {
      env,
      stdin: Buffer.from(
        JSON.stringify({
          email: credentials.email,
          ...(organizationSlug === "github" && {
            password: credentials.password,
            name: "Git",
          }),
          role: "admin",
          organizationSlug,
        }),
      ),
    });
    expect(result.exitCode).toBe(0);
  }
  [{ id: one }, { id: two }, { id: foreign }] =
    await db`insert into forge.repositories(organization_id,canonical_url) values(${org},'https://github.com/team/one'),(${org},'https://github.com/team/two'),(${other},'https://github.com/team/one') returning id`;
  api = await createApi(env);
  await api.app.listen(0, "127.0.0.1");
  base = await api.app.getUrl();
  const res = await fetch(base + "/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(credentials),
  });
  cookie = res.headers.get("set-cookie")!.split(";")[0];
});
afterAll(async () => {
  await api?.close();
  await db.close();
});
const request = (repositoryIds = [one, two], tenant = "github", session = cookie) =>
  fetch(base + "/api/organizations/" + tenant + "/github/installations", {
    method: "POST",
    headers: { cookie: session, origin, "content-type": "application/json" },
    body: JSON.stringify({ installationId: "42", repositoryIds }),
  });
async function pending(ids = [one, two]) {
  const res = await request(ids);
  expect(res.status).toBe(202);
  const body = await res.json();
  expect(body).toEqual({
    requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
    status: "pending",
  });
  return body.requestId;
}
function approve(requestId: string, code = 0, accountId = "7", repositoryIds = [one, two]) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--preload",
      import.meta.dir + "/github-mock.test.ts",
      import.meta.dir + "/github-confirm.ts",
    ],
    {
      env,
      stdin: Buffer.from(
        JSON.stringify({
          requestId,
          organizationId: org,
          accountId,
          repositoryIds,
        }),
      ),
    },
  );
  expect([
    result.exitCode,
    result.stdout.toString().trim(),
    result.stderr.toString().trim(),
  ]).toEqual(code ? [2, "", '{"code":"invalid_input"}'] : [0, '{"status":"active"}', ""]);
}
const grants = async () => [
  ...(await db`select repository_id,github_repo_id::text from forge.github_grants order by github_repo_id`),
];
test("LSAC44 request", async () => {
  expect((await request([])).status).toBe(400);
  expect((await request([one], "github", "")).status).toBe(401);
  for (const role of ["operator", "reader", "admin"]) {
    await db`update forge.memberships set role=${role} where organization_id=${org}`;
    if (role !== "admin") expect((await request()).status).toBe(403);
  }
  expect((await request([foreign])).status).toBe(404);
  approve(await pending());
  const conflict = await request([foreign], "external");
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ code: "conflict" });
  const del = await fetch(base + "/api/organizations/github/repositories/" + one, {
    method: "DELETE",
    headers: { origin, cookie },
  });
  expect(del.status).toBe(409);
});
test("LSAC44 confirm", async () => {
  await db`delete from forge.github_grants`;
  const id = await pending();
  approve(id, 2, "9");
  approve(id, 2, "7", [one]);
  await db`update forge.repositories set canonical_url='https://github.com/team/outside' where id=${two}`;
  approve(id, 2);
  approve(await pending(), 2);
  expect(await grants()).toEqual([]);
  await db`update forge.repositories set canonical_url='https://github.com/team/two' where id=${two}`;
  approve(id);
  approve(id, 2);
  expect(await grants()).toEqual([
    { repository_id: one, github_repo_id: "11" },
    { repository_id: two, github_repo_id: "12" },
  ]);
  approve(await pending([one]), 0, "7", [one]);
  expect(await grants()).toEqual([{ repository_id: one, github_repo_id: "11" }]);
});
const read = (tenant = org, repo = one) => readGithubMetadata(drizzle(db), env, tenant, "42", repo);
test("LSAC44 read", async () => {
  const token = crypto.randomUUID();
  const clock = spyOn(Date, "now").mockReturnValue(Date.now());
  let ttl = 3600000,
    suspended = false,
    moved = false,
    swapped = false,
    fail = false;
  const logs = [
    spyOn(console, "log"),
    spyOn(console, "error"),
    spyOn(console, "warn"),
    spyOn(console, "info"),
    spyOn(console, "debug"),
  ];
  for (const logger of logs) logger.mockImplementation(() => {});
  const calls: RequestInit[] = [];
  const mock = spyOn(globalThis, "fetch").mockImplementation(async (path: any, opts: any) => {
    if (path.endsWith("/access_tokens")) {
      calls.push(opts);
      return Response.json({
        token,
        expires_at: new Date(Date.now() + ttl).toISOString(),
      });
    }
    if (
      path.endsWith("/repositories/11") &&
      (fail || opts.headers.Authorization !== "Bearer " + token)
    )
      throw Error(token);
    if (suspended && path.endsWith("/installation"))
      return Response.json({ ...link, suspended_at: new Date().toISOString() });
    if (moved && path.endsWith("/one"))
      return Response.json({
        id: 11,
        html_url: "https://github.com/team/renamed",
        owner: { id: 7 },
      });
    if (swapped && path.endsWith("/one"))
      return Response.json({
        id: 13,
        html_url: "https://github.com/team/one",
        owner: { id: 7 },
      });
    return mockGithub(path);
  });
  try {
    const denied = async (p = read()) => {
      await expect(p).rejects.toThrow(/^github_read_denied$/);
    };
    await denied(read(other));
    await denied(read(org, two));
    suspended = true;
    await denied();
    suspended = false;
    moved = true;
    await denied();
    moved = false;
    await db`update forge.repositories set canonical_url='https://github.com/team/moved' where id=${one}`;
    await denied();
    await db`update forge.repositories set canonical_url='https://github.com/team/one' where id=${one}`;
    swapped = true;
    await denied();
    swapped = false;
    expect(calls).toHaveLength(0);
    for (const k of [first, second]) {
      env.GITHUB_APP_PRIVATE_KEY = pem(k);
      expect(await read()).toEqual({
        id: "11",
        canonicalUrl: "https://github.com/team/one",
        private: true,
      });
      const opts = calls.at(-1) as {
        method: string;
        body: string;
        headers: Record<string, string>;
      };
      expect(opts.method).toBe("POST");
      expect(JSON.parse(opts.body)).toEqual({
        repository_ids: [11],
        permissions: { contents: "read" },
      });
      const [a, b, c] = opts.headers.Authorization.slice(7).split(".");
      expect(
        verify("RSA-SHA256", Buffer.from(a + "." + b), k.publicKey, Buffer.from(c, "base64url")),
      ).toBe(true);
    }
    ttl = 1;
    expect((await read()).id).toBe("11");
    for (ttl of [-1, 0, 3600001]) await denied();
    ttl = 3500000;
    fail = true;
    await denied();
    expect(calls.length).toBe(7);
    const persisted = await db`select row_to_json(g)::text from forge.github_grants g
      union all select row_to_json(i)::text from forge.github_installations i
      union all select row_to_json(r)::text from forge.github_requests r
      union all select row_to_json(d)::text from forge.github_deliveries d
      union all select row_to_json(e)::text from forge.events e`;
    expect(JSON.stringify(persisted).includes(token)).toBe(false);
    expect(logs.some((logger) => JSON.stringify(logger.mock.calls).includes(token))).toBe(false);
  } finally {
    for (const logger of logs) logger.mockRestore();
    clock.mockRestore();
    mock.mockRestore();
  }
});
const payload = (action: string) =>
  JSON.stringify({
    action,
    installation: link,
    repositories_removed: action === "removed" ? [{ id: 11 }] : [],
    repositories_added: action === "added" ? [{ id: 11, full_name: "team/one" }] : [],
  });
function hook(
  body: string,
  id: string = crypto.randomUUID(),
  key = secret,
  signed = body,
  event = "installation",
) {
  return fetch(base + "/api/webhooks/github", {
    method: "POST",
    headers: {
      "x-github-delivery": id,
      "x-github-event": event,
      "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(signed).digest("hex"),
    },
    body,
  });
}
test("LSAC44 hooks", async () => {
  approve(await pending());
  expect(await grants()).toHaveLength(2);
  const id = crypto.randomUUID(),
    body = payload("removed");
  expect((await hook(body + " ", id, secret, body)).status).toBe(401);
  expect(await db`select * from forge.github_deliveries`).toHaveLength(0);
  const remove = () => hook(body, id, secret, body, "installation_repositories");
  expect((await Promise.all([remove(), remove()])).map((r) => r.status)).toEqual([204, 204]);
  expect(await db`select * from forge.github_deliveries`).toHaveLength(1);
  expect((await hook(body + " ", id)).status).toBe(400);
  expect(await grants()).toEqual([{ repository_id: two, github_repo_id: "12" }]);
  const added = payload("added");
  expect((await hook(added, undefined, old, added, "installation_repositories")).status).toBe(204);
  expect(await grants()).toEqual([{ repository_id: two, github_repo_id: "12" }]);
  delete env.GITHUB_WEBHOOK_SECRET_PREVIOUS;
  expect((await hook(added, undefined, old)).status).toBe(401);
  for (const action of ["suspend", "deleted"]) {
    approve(await pending());
    expect((await remove()).status).toBe(204);
    expect(await grants()).toHaveLength(2);
    expect((await hook(payload(action))).status).toBe(204);
    expect(await grants()).toHaveLength(0);
    await expect(read()).rejects.toThrow("github_read_denied");
  }
  expect((await request()).status).toBe(409);
});
test("LSAC44 limits", async () => {
  delete env.GITHUB_WEBHOOK_SECRET;
  expect((await hook("{}")).status).toBe(503);
  for (const call of [() => request([], "github", ""), () => hook("{}")]) {
    let res: Response;
    for (let i = 0; i < 121; i++) {
      res = await call();
      await res.text();
      if (res.status === 429) break;
    }
    expect(res!.status).toBe(429);
    expect(Number(res!.headers.get("Retry-After"))).toBeGreaterThan(0);
  }
});
