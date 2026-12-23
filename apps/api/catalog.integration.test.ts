import { beforeAll, afterAll, test, expect, spyOn } from "bun:test";
import { SQL } from "bun";
import { createApi } from "./server.js";
import { openapi } from "./openapi.js";

const url = process.env.TEST_DATABASE_URL ?? "";
if (
  !/^forge_test_[a-f0-9]{32}$/.test(process.env.FORGE_TEST_DB ?? "") ||
  new URL(url).pathname !== `/${process.env.FORGE_TEST_DB}`
)
  throw Error("Use bun run test:db");
const db = new SQL(url),
  origin = "https://catalog.example.org";
const env = {
  ...process.env,
  DATABASE_URL: url,
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
};
let api: Awaited<ReturnType<typeof createApi>>,
  base: string,
  cookie: string,
  org: string,
  other: string;
async function start() {
  api = await createApi(env);
  await api.app.listen(0, "127.0.0.1");
  base = await api.app.getUrl();
}
const credentials = { email: "catalog@example.org", password: crypto.randomUUID() };
async function login(account = credentials) {
  const result = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(account),
  });
  expect(result.status).toBe(200);
  return result.headers.get("set-cookie")?.split(";")[0] ?? "";
}
const role = (value: string) =>
  db`update forge.memberships set role=${value} where organization_id=${org}`;
const projects = "/projects",
  repos = "/repositories",
  slug = { slug: "forge" },
  repo = { canonicalUrl: "https://git.example/Forge" },
  task = { key: "LS-1" };
async function request(
  method: string,
  path: string,
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
  tenant = "catalog",
) {
  const res = await fetch(`${base}/api/organizations/${tenant}${path}`, {
    method,
    headers: { origin, cookie, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  expect([method, path, res.status]).toEqual([method, path, status]);
  if (status === 204) {
    expect(raw).toBe("");
    return;
  }
  const data = JSON.parse(raw);
  if ([400, 401, 403, 404, 500].includes(status))
    expect(data).toEqual({
      code: (
        {
          400: "invalid_input",
          401: "unauthenticated",
          403: "forbidden",
          404: "not_found",
          500: "internal_error",
        } as Record<number, string>
      )[status],
    });
  return data;
}
const get = (path: string) => request("GET", path, 200);
const post = (path: string, data: object, key?: string) =>
  request("POST", path, 201, data, key ? { "Idempotency-Key": key } : {});
const put = (path: string, data?: object) => request("PUT", path, data ? 200 : 204, data);
const remove = (path: string) => request("DELETE", path, 204);
const patch = (path: string, data: object) => request("PATCH", path, 200, data);
const checkConflict = async (method: string, path: string, code: string, body?: object) =>
  expect(await request(method, path, 409, body)).toEqual({ code });
let p: string,
  q: string,
  r: string,
  x: string,
  y: string,
  t: string,
  conf: string,
  tasks: string,
  v: string;
beforeAll(async () => {
  [{ id: org }, { id: other }] =
    await db`insert into forge.organizations(slug) values('catalog'),('another') returning id`;
  for (const organizationSlug of ["catalog", "another"]) {
    const result = Bun.spawnSync([process.execPath, `${import.meta.dir}/dist/provision.js`], {
      env,
      stdin: Buffer.from(
        JSON.stringify({
          email: credentials.email,
          ...(organizationSlug === "catalog" && { password: credentials.password, name: "User" }),
          role: "admin",
          organizationSlug,
        }),
      ),
    });
    expect(result.exitCode).toBe(0);
  }
  await start();
  cookie = await login();
  p = `${projects}/${(await post(projects, slug)).id}`;
  q = `${projects}/${(await post(projects, { slug: "second" })).id}`;
  x = (await post(repos, repo)).id;
  y = (await post(repos, { canonicalUrl: "https://git.example/Y" })).id;
  r = `${repos}/${x}`;
  tasks = `${p}/tasks`;
  t = `${tasks}/${(await post(tasks, task)).id}`;
  conf = `${p}/configuration`;
  v = p + r;
});
afterAll(async () => {
  await api?.close();
  await db.close();
});
test("LSAC21 C1 - invalid sessions", async () => {
  const expired = await login();
  await db`update auth.session set expires_at=now()-interval '1 day' where user_id=(select id from auth."user" where email=${credentials.email})`;
  cookie = await login();
  const revoked = await login();
  expect(
    (
      await fetch(`${base}/api/auth/sign-out`, {
        method: "POST",
        headers: { origin, cookie: revoked },
      })
    ).status,
  ).toBe(200);
  for (const value of ["", expired, revoked])
    for (const [method, path, data] of routes())
      await request(method, path, 401, data, { cookie: value });
});
test("LSAC21 C2 - unknown or unrelated tenant", async () => {
  for (const name of ["west", "unknown"])
    for (const [method, path, data] of routes()) await request(method, path, 404, data, {}, name);
  expect(await db`select id from forge.projects where slug='denied'`).toHaveLength(0);
});
test("LSAC21 C3 - parent and tenant boundaries", async () => {
  const b = await request("POST", repos, 201, repo, {}, "another");
  await request("PATCH", `${repos}/${b.id}`, 404, { canonicalUrl: "https://git.example/b" });
  expect(await request("GET", `${repos}/${b.id}`, 200, undefined, {}, "another")).toEqual(b);
  await request("GET", q + t.slice(p.length), 404);
  await request("DELETE", q + t.slice(p.length), 404);
  await request("GET", `${projects}/${crypto.randomUUID()}/tasks`, 404);
});
const reads = () => [projects, p, repos, r, p + repos, conf, tasks, t];
const adminWrites = () =>
  [
    ["POST", projects, { slug: "denied" }],
    ["PATCH", p, { slug: "changed" }],
    ["DELETE", p],
    ["POST", repos, { canonicalUrl: "https://git.org/denied" }],
    ["PATCH", r, { canonicalUrl: "https://git.org/changed" }],
    ["DELETE", r],
    ["PUT", v],
    ["DELETE", v],
    ["PUT", conf, { defaultRepositoryId: null }],
    ["DELETE", t],
  ] as const;
const taskWrites = () =>
  [
    ["POST", tasks, { key: "denied" }],
    ["PATCH", t, { key: "changed" }],
  ] as const;
const routes = () => [
  ...reads().map((path) => ["GET", path, undefined] as const),
  ...adminWrites(),
  ...taskWrites(),
];
test("LSAC21 C4 - all reads by role", async () => {
  for (const name of ["admin", "operator", "reader"]) {
    await role(name);
    for (const path of reads()) await get(path);
    expect(await get(p + repos)).toEqual({ items: [], nextCursor: null });
  }
  await role("admin");
});
test("LSAC21 C5 - matrix on same cookie", async () => {
  await put(`${p + repos}/${y}`);
  const snapshot = async () => Promise.all([projects, repos, tasks, p + repos, conf].map(get));
  const before = await snapshot();
  for (const name of ["reader", "operator"]) {
    await role(name);
    for (const [method, path, data] of [
      ...adminWrites(),
      ...(name === "reader" ? taskWrites() : []),
    ])
      await request(method, path, 403, data, { role: "admin" });
    await request("PUT", conf, 403, { defaultRepositoryId: y });
    await request("DELETE", `${p + repos}/${y}`, 403);
    expect(await snapshot()).toEqual(before);
  }
  await role("admin");
  expect((await get(t)).key).toBe(task.key);
  await remove(`${p + repos}/${y}`);
});
test("LSAC21 C6 - untrusted origin", async () => {
  for (const [method, path, data] of [...adminWrites(), ...taskWrites()])
    await request(method, path, 403, data, { origin: "https://evil.example" });
});
test("LSAC21 C7 - strict inputs", async () => {
  await request("GET", `${projects}/oops`, 400);
  await request("GET", projects, 400, undefined, {}, "INVALID");
  await request("GET", projects, 401, undefined, { cookie: "" }, "INVALID");
  const large = { key: "large", description: "a".repeat(1024 * 1024) };
  await request("POST", tasks, 401, large, { cookie: "" });
  await request("POST", tasks, 403, large, { origin: "https://evil.example" });
  const created = await post(tasks, large);
  expect(created.description === large.description).toBe(true);
  await remove(`${tasks}/${created.id}`);
  for (const data of [{}, { slug: "A_B" }, { ...slug, organizationId: other }])
    await request("PATCH", p, 400, data);
  for (const canonicalUrl of [
    "https://u:p@git.org/r",
    "https://git.org/r?x",
    "https://git.org/r#ref",
    "https://Git.org/r",
    "https://git.org/r.git",
    "https://git.org/r/",
  ])
    await request("POST", repos, 400, { canonicalUrl });
  for (const data of [{ key: " " }, { key: " x" }, { title: " " }, { projectId: x }, {}])
    await request("PATCH", t, 400, data);
  for (const key of ["two words", "a".repeat(129)])
    await request("POST", projects, 400, slug, { "Idempotency-Key": key });
});
test("LSAC21 C8 - isolated create and read", async () => {
  for (const [path, data] of [
    [projects, { slug: "shared" }],
    [repos, { canonicalUrl: "https://git.example/shared" }],
  ] as const) {
    const a = await post(path, data),
      b = await request("POST", path, 201, data, {}, "another");
    expect(a.id).not.toBe(b.id);
    const ids = (await get(path)).items.map((item: { id: string }) => item.id);
    expect(ids).toContain(a.id);
    expect(ids).not.toContain(b.id);
    expect(await get(`${path}/${a.id}`)).toEqual({ id: a.id, ...data });
    expect(await request("GET", `${path}/${b.id}`, 200, undefined, {}, "another")).toEqual({
      id: b.id,
      ...data,
    });
  }
});
test("LSAC21 C9 - competing inserts and rename", async () => {
  for (const [path, data] of [
    [projects, { slug: "race" }],
    [repos, { canonicalUrl: "https://git.example/race" }],
  ] as const) {
    const results = await Promise.all(
      [1, 2].map(() =>
        fetch(`${base}/api/organizations/catalog${path}`, {
          method: "POST",
          headers: { cookie, origin, "content-type": "application/json" },
          body: JSON.stringify(data),
        }),
      ),
    );
    expect(results.map((a) => a.status).sort()).toEqual([201, 409]);
    expect(await results.find((a) => a.status === 409)?.json()).toEqual({ code: "duplicate" });
  }
  await checkConflict("PATCH", r, "duplicate", { canonicalUrl: "https://git.example/Y" });
  expect(await get(r)).toEqual({ id: x, ...repo });
  await checkConflict("PATCH", q, "duplicate", slug);
  expect((await get(q)).slug).toBe("second");
});
test("LSAC21 C10 - update by stable id", async () => {
  for (const [path, data] of [
    [p, { slug: "new" }],
    [r, { canonicalUrl: "https://git.example/new" }],
  ] as const) {
    const expected = { ...data, id: path.split("/").pop() };
    expect(await patch(path, data)).toEqual(expected);
    expect(await get(path)).toEqual(expected);
  }
});
test("LSAC21 C11 - repeat deletion", async () => {
  for (const [path, data] of [
    [projects, { slug: "temporary" }],
    [repos, { canonicalUrl: "https://git.example/tmp" }],
  ] as const) {
    const target = `${path}/${(await post(path, data)).id}`;
    await remove(target);
    await request("GET", target, 404);
    await request("DELETE", target, 404);
  }
});
test("LSAC21 C12 - protect each dependent", async () => {
  const project = (await post(projects, { slug: "guard" })).id;
  await db`insert into forge.credential_refs(organization_id,project_id,reference) values(${org},${project},${crypto.randomUUID()})`;
  await checkConflict("DELETE", `${projects}/${project}`, "in_use");
  expect(await db`select id from forge.credential_refs where project_id=${project}`).toHaveLength(
    1,
  );
  const a = (await post(`${q}/tasks`, task)).id,
    b = (await post(repos, { canonicalUrl: "https://git.example/run" })).id;
  await put(`${q + repos}/${b}`);
  await checkConflict("DELETE", `${repos}/${b}`, "in_use");
  await db`insert into forge.runs(organization_id,project_id,task_id,repository_id) values(${org},${q.split("/")[2]},${a},${b})`;
  for (const path of [`${q}/tasks/${a}`, `${q + repos}/${b}`])
    await checkConflict("DELETE", path, "in_use");
  expect(await db`select id from forge.runs where task_id=${a}`).toHaveLength(1);
});
test("LSAC21 C13 - block linked URL changes", async () => {
  const original = await get(r);
  await put(v);
  await checkConflict("PATCH", r, "in_use", repo);
  await put(q + r);
  await checkConflict("PATCH", r, "in_use", repo);
  expect(await get(r)).toEqual(original);
  await remove(v);
  await remove(q + r);
  await patch(r, repo);
  const replacement = { canonicalUrl: "https://git.example/changed" };
  const [result] = await Promise.all([
    fetch(`${base}/api/organizations/catalog${r}`, {
      method: "PATCH",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify(replacement),
    }),
    put(v),
  ]);
  expect([200, 409]).toContain(result.status);
  expect((await get(r)).canonicalUrl).toBe(
    result.status === 200 ? replacement.canonicalUrl : repo.canonicalUrl,
  );
  await checkConflict(
    "PATCH",
    r,
    "in_use",
    original.canonicalUrl === repo.canonicalUrl
      ? replacement
      : { canonicalUrl: original.canonicalUrl },
  );
});
const linked = async (project: string, id: string) =>
  (await get(project + repos)).items.filter((item: { id: string }) => item.id === id).length;
test("LSAC21 C14 - shared link", async () => {
  await put(v);
  await put(v);
  await put(q + r);
  for (const project of [p, q]) expect(await linked(project, x)).toBe(1);
});
test("LSAC21 C15 - foreign link", async () => {
  const b = (await request("GET", repos, 200, undefined, {}, "another")).items[0].id;
  await request("PUT", `${p + repos}/${b}`, 404);
  expect(await linked(p, b)).toBe(0);
});
const config = (defaultRepositoryId: string | null) => ({ defaultRepositoryId });
test("LSAC21 C16 - no implicit selection", async () => {
  expect(await get(conf)).toEqual(config(null));
});
test("LSAC21 C17 - replace default", async () => {
  await put(`${p + repos}/${y}`);
  for (const project of [p, q])
    expect(await put(`${project}/configuration`, config(x))).toEqual(config(x));
  await put(conf, config(y));
  expect(await get(conf)).toEqual(config(y));
  expect(await get(`${q}/configuration`)).toEqual(config(x));
});
test("LSAC21 C18 - reject unrelated default", async () => {
  await request("PUT", `${q}/configuration`, 404, config(y));
  expect(await get(`${q}/configuration`)).toEqual(config(x));
});
test("LSAC21 C19 - retain selected repository", async () => {
  await checkConflict("DELETE", `${p + repos}/${y}`, "in_use");
  expect(await get(conf)).toEqual(config(y));
});
test("LSAC21 C20 - clear twice", async () => {
  for (let i = 0; i < 2; i++) expect(await put(conf, config(null))).toEqual(config(null));
  expect(await get(conf)).toEqual(config(null));
});
test("LSAC21 C21 - remove only one link", async () => {
  await remove(v);
  expect(await linked(p, x)).toBe(0);
  expect(await linked(q, x)).toBe(1);
  await get(r);
  await request("DELETE", v, 404);
});
test("LSAC21 C22 - optional text", async () => {
  for (const name of ["admin", "operator"]) {
    await role(name);
    const row = await post(tasks, { key: name });
    expect(row).toEqual({
      id: expect.any(String),
      projectId: p.split("/")[2],
      key: name,
      title: null,
      description: null,
    });
  }
});
test("LSAC21 C23 - partial edit", async () => {
  const a = await post(tasks, { key: "original", title: "Title", description: "Body" });
  expect(a).toEqual({
    id: expect.any(String),
    projectId: p.split("/")[2],
    key: "original",
    title: "Title",
    description: "Body",
  });
  const path = `${tasks}/${a.id}`;
  await patch(path, { key: "edited", title: null });
  expect(await get(path)).toEqual({ ...a, key: "edited", title: null });
});
test("LSAC21 C24 - task keys", async () => {
  await checkConflict("POST", tasks, "duplicate", task);
  const a = await post(tasks, { key: "ls-1" });
  await checkConflict("PATCH", `${tasks}/${a.id}`, "duplicate", task);
  await post(`${q}/tasks`, { key: "ls-1" });
});
test("LSAC21 C25 - admin deletion only", async () => {
  await request("DELETE", t, 403);
  await role("admin");
  await remove(t);
  await request("GET", t, 404);
});
test("LSAC21 C26 - repeat concurrent POST after restart and edits", async () => {
  const examples = [
    [projects, { slug: "retry" }, { slug: "edited" }],
    [
      repos,
      { canonicalUrl: "https://git.example/retry" },
      { canonicalUrl: "https://git.example/edited" },
    ],
    [tasks, { key: "retry" }, { title: "edited" }],
  ] as const;
  const originals = [];
  for (const [path, data, edit] of examples) {
    const [a, b] = await Promise.all([post(path, data, "retry"), post(path, data, "retry")]);
    expect(a).toEqual(b);
    originals.push(a);
    await patch(`${path}/${a.id}`, edit);
    expect((await get(path)).items.filter((row: { id: string }) => row.id === a.id)).toHaveLength(
      1,
    );
  }
  await api?.close();
  await start();
  for (const [i, [path, data]] of examples.entries())
    expect(await post(path, data, "retry")).toEqual(originals[i]);
  await role("reader");
  for (const [path, data] of examples)
    await request("POST", path, 403, data, { "Idempotency-Key": "retry" });
  await role("admin");
  const [member] = await db`delete from forge.memberships where organization_id=${org} returning *`;
  for (const [path, data] of examples)
    await request("POST", path, 404, data, { "Idempotency-Key": "retry" });
  await db`insert into forge.memberships ${db(member)}`;
});
test("LSAC21 C27 - key scope and conflict", async () => {
  const second = { email: "second-catalog@example.org", password: crypto.randomUUID() };
  const user = Bun.spawnSync([process.execPath, `${import.meta.dir}/dist/provision.js`], {
    env,
    stdin: Buffer.from(
      JSON.stringify({ ...second, name: "Second", organizationSlug: "catalog", role: "admin" }),
    ),
  });
  expect(user.exitCode).toBe(0);
  await request(
    "POST",
    projects,
    201,
    { slug: "second-user" },
    { "Idempotency-Key": "retry", cookie: await login(second) },
  );
  expect(
    await request("POST", tasks, 409, { key: "different" }, { "Idempotency-Key": "retry" }),
  ).toEqual({ code: "idempotency_conflict" });
  await post(`${q}/tasks`, { key: "retry" }, "retry");
  await request(
    "POST",
    projects,
    201,
    { slug: "tenant" },
    { "Idempotency-Key": "retry" },
    "another",
  );
});
test("LSAC21 C28 - expiration", async () => {
  const data = { slug: "expiry" },
    headers = { "Idempotency-Key": "expiry" };
  const [{ start }] = await db`select clock_timestamp()::text as start`;
  const a = await post(projects, data, "expiry");
  const [receipt] =
    await db`select expires_at between ${start}::timestamptz + interval '24 hours' and clock_timestamp()+interval '24 hours' as exact from forge.idempotency_keys where key='expiry'`;
  expect(receipt.exact).toBe(true);
  await db`update forge.idempotency_keys set expires_at=clock_timestamp()+interval '1 second' where key='expiry'`;
  expect(await post(projects, data, "expiry")).toEqual(a);
  await db`update forge.idempotency_keys set expires_at=clock_timestamp() where key='expiry'`;
  expect(await request("POST", projects, 409, data, headers)).toEqual({ code: "duplicate" });
  await post(projects, { slug: "after" }, "expiry");
});
test("LSAC21 C29 - atomic failed receipt", async () => {
  const data = { slug: "rollback" },
    headers = { "Idempotency-Key": "rollback" };
  await request("POST", projects, 400, {}, headers);
  await request("POST", projects, 409, { slug: "expiry" }, headers);
  await db`alter table forge.idempotency_keys add constraint simulate check(false) not valid`;
  try {
    await request("POST", projects, 500, data, headers);
  } finally {
    await db`alter table forge.idempotency_keys drop constraint simulate`;
  }
  expect(await db`select id from forge.projects where slug='rollback'`).toHaveLength(0);
  await post(projects, data, "rollback");
});
test("LSAC21 C30 - UUID cursor", async () => {
  const parent = `${projects}/${(await post(projects, { slug: "pagination" })).id}`;
  const ids = [];
  for (let i = 0; i < 21; i++) ids.push((await post(`${parent}/tasks`, { key: String(i) })).id);
  const first = await get(`${parent}/tasks`);
  expect(first.items).toHaveLength(20);
  const last = await get(`${parent}/tasks?after=${first.nextCursor}`);
  expect(last.items).toHaveLength(1);
  expect(last.nextCursor).toBeNull();
  expect([...first.items, ...last.items].map((row) => row.id)).toEqual(ids.sort());
  const collections = [
    [projects, await db`select id from forge.projects where organization_id=${org} order by id`],
    [repos, await db`select id from forge.repositories where organization_id=${org} order by id`],
    [
      tasks,
      await db`select id from forge.tasks where organization_id=${org} and project_id=${p.split("/")[2]} order by id`,
    ],
    [
      q + repos,
      await db`select repository_id as id from forge.project_repositories where organization_id=${org} and project_id=${q.split("/")[2]} order by repository_id`,
    ],
  ] as const;
  for (const [path, expected] of collections) {
    const all = (await get(`${path}?limit=100`)).items;
    expect(all.length).toBeGreaterThan(1);
    expect(all.map((item: { id: string }) => item.id)).toEqual(
      expected.map((item: { id: string }) => item.id),
    );
    let after = null;
    for (const item of all) {
      const page = await get(`${path}?limit=1${after ? `&after=${after}` : ""}`);
      expect(page.items).toEqual([item]);
      after = page.nextCursor;
      expect(after).toBe(item === all.at(-1) ? null : item.id);
    }
  }
});
test("LSAC21 C31 - empty page", async () => {
  const project = await post(projects, { slug: "empty" });
  expect(await get(`${projects}/${project.id}/tasks`)).toEqual({
    items: [],
    nextCursor: null,
  });
});
test("LSAC21 C32 - page bounds", async () => {
  for (const query of ["limit=0", "limit=101", "limit=1.5", "after=no", "limit=1&limit=2", "bad=1"])
    await request("GET", `${projects}?${query}`, 400);
  await get(`${projects}?limit=100`);
});
test("LSAC21 C33 - OpenAPI matches HTTP catalog", async () => {
  const spec = await Bun.file(`${import.meta.dir}/openapi.json`).json();
  expect(spec).toEqual(JSON.parse(JSON.stringify(openapi)));
  expect(spec.openapi).toBe("3.1.0");
  expect(spec.components.securitySchemes.session.in).toBe("cookie");
  const expected = routes();
  expect(Object.values(spec.paths).flatMap((value) => Object.keys(value as object))).toHaveLength(
    expected.length + 1,
  );
  const artifact = spec.paths["/api/organizations/{slug}/artifacts/{id}"].get;
  expect(artifact.operationId).toBe("getArtifact");
  expect(artifact["x-roles"]).toEqual(["admin", "operator", "reader"]);
  expect(Object.keys(artifact.responses)).toEqual(["200", "400", "401", "404", "429", "503"]);
  for (const [method, path, body] of expected) {
    const templated = path
      .replace(p, "/projects/{projectId}")
      .replace(r, "/repositories/{repositoryId}")
      .replace(t.slice(p.length), "/tasks/{taskId}");
    const op = spec.paths[`/api/organizations/{slug}${templated}`][method.toLowerCase()];
    expect(op.security).toEqual([{ session: [] }]);
    expect(op["x-roles"]).toEqual(
      method === "GET"
        ? ["admin", "operator", "reader"]
        : path.includes("/tasks") && method !== "DELETE"
          ? ["admin", "operator"]
          : ["admin"],
    );
    for (const status of [
      400,
      401,
      404,
      500,
      ...(method !== "GET" ? [403] : []),
      ...(["POST", "PATCH", "DELETE"].includes(method) ? [409] : []),
    ])
      expect(op.responses[status].content["application/json"].schema).toBeDefined();
    const status =
      method === "POST" ? 201 : method === "DELETE" || (method === "PUT" && !body) ? 204 : 200;
    if (status !== 204)
      expect(op.responses[status].content["application/json"].schema).toBeDefined();
    else expect(op.responses[204]).toBeDefined();
    if (body) expect(op.requestBody.content["application/json"].schema).toBeDefined();
    const fields =
      path === conf
        ? ["defaultRepositoryId"]
        : path.includes("/tasks")
          ? ["id", "projectId", "key", "title", "description"]
          : path.includes("/repositories")
            ? ["id", "canonicalUrl"]
            : ["id", "slug"];
    if (body) {
      const input = op.requestBody.content["application/json"].schema;
      expect(Object.keys(input.properties).sort()).toEqual(
        fields.filter((name) => !["id", "projectId"].includes(name)).sort(),
      );
      expect(input.additionalProperties).toBe(false);
      const required = path.includes("/tasks")
        ? method === "POST"
          ? ["key"]
          : []
        : Object.keys(input.properties);
      expect(input.required ?? []).toEqual(required);
      if (method === "PATCH" && path.includes("/tasks")) expect(input.minProperties).toBe(1);
    }
    if (status !== 204) {
      const output = op.responses[status].content["application/json"].schema;
      const collection = method === "GET" && [projects, repos, tasks, p + repos].includes(path);
      if (collection) expect(output.required.sort()).toEqual(["items", "nextCursor"]);
      const item = collection ? output.properties.items.items : output;
      expect(item.required.sort()).toEqual(fields.sort());
      expect(Object.keys(item.properties).sort()).toEqual(fields);
    }
    for (const [status, code] of Object.entries({
      400: "invalid_input",
      401: "unauthenticated",
      404: "not_found",
      500: "internal_error",
      ...(method !== "GET" && { 403: "forbidden" }),
    })) {
      const schema = op.responses[status].content["application/json"].schema;
      expect(schema.required).toEqual(["code"]);
      expect(schema.properties.code.enum).toEqual([code]);
    }
    if (["POST", "PATCH", "DELETE"].includes(method)) {
      const conflict =
        method === "POST"
          ? ["duplicate", "idempotency_conflict"]
          : method === "DELETE"
            ? ["in_use"]
            : path === r
              ? ["duplicate", "in_use"]
              : ["duplicate"];
      expect(op.responses[409].content["application/json"].schema.properties.code.enum).toEqual(
        conflict,
      );
    }
    const names = op.parameters.map((v: { name: string }) => v.name);
    if (method === "POST") expect(names).toContain("Idempotency-Key");
    if (method === "GET" && [projects, repos, tasks, p + repos].includes(path))
      expect(names).toEqual(expect.arrayContaining(["limit", "after"]));
  }
});
test("LSAC21 C34 - no credentials in output", async () => {
  const secret = crypto.randomUUID(),
    logs: string[] = [];
  const spies = [spyOn(console, "error"), spyOn(console, "log"), spyOn(console, "warn")];
  for (const spy of spies)
    spy.mockImplementation((...args: unknown[]) => {
      logs.push(Bun.inspect(args));
    });
  try {
    await get(p);
    await db`alter table forge.idempotency_keys add constraint log_failure check(false) not valid`;
    try {
      await request("POST", projects, 500, { slug: "log-failure" }, { "Idempotency-Key": "logs" });
    } finally {
      await db`alter table forge.idempotency_keys drop constraint log_failure`;
    }
    await request("POST", repos, 400, { canonicalUrl: `https://a:${secret}@git.org/r` });
    await checkConflict("POST", projects, "duplicate", { slug: "expiry" });
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  for (const file of ["openapi.json", "../../README.md"])
    logs.push(await Bun.file(`${import.meta.dir}/${file}`).text());
  for (const value of [
    secret,
    cookie.split("=")[1],
    env.BETTER_AUTH_SECRET,
    url,
    credentials.password,
    ...[decodeURIComponent(new URL(url).password)].filter(Boolean),
  ])
    expect(logs.join("")).not.toContain(value);
});
