import { beforeAll, afterAll, beforeEach, test, expect, spyOn } from "bun:test";
import { SQL } from "bun";
import { createApi } from "./server.js";

const url = process.env.TEST_DATABASE_URL ?? "";
if (
  !/^forge_test_[a-f0-9]{32}$/.test(process.env.FORGE_TEST_DB ?? "") ||
  new URL(url).pathname !== `/${process.env.FORGE_TEST_DB}`
)
  throw Error("Use bun run test:db");
const db = new SQL(url),
  id = () => crypto.randomUUID(),
  origin = "https://linear.example.org";
const workspace = id(),
  remote = id(),
  org = id(),
  p = id(),
  q = id(),
  other = id(),
  foreign = id(),
  secret = id();
const env = {
  ...process.env,
  DATABASE_URL: url,
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: id() + id(),
  FORGE_LINEAR_TEST: secret,
};
let server: Awaited<ReturnType<typeof createApi>>, base: string, cookie: string;
const credentials = { email: "linear@example.org", password: id() };
const mapping = { linearProjectId: remote };
const project = (projectId: string) => `/projects/${projectId}`;
const path = `${project(p)}/linear`,
  imports = `${path}/imports`;
const issue = () => ({
  id: id(),
  identifier: `LS-${Math.floor(Math.random() * 1e9)}`,
  title: "Tarefa",
  description: "Descrição",
  project: { id: remote } as { id: string } | null,
});
const comment = () => ({
  id: id(),
  parentId: null as string | null,
  createdAt: "2026-12-01T12:00:00.000Z",
  body: "Texto",
  user: null as { id: string; name: string } | null,
});
let current = issue(),
  pages: ReturnType<typeof comment>[][],
  calls: number,
  hook: (page: number) => Promise<Response | undefined>,
  workspaceId: string;
const input = () => ({ issueId: current.identifier });
async function simulate(endpoint: string, options: RequestInit) {
  calls++;
  const { variables, query } = JSON.parse(String(options.body));
  if (
    endpoint !== "https://api.linear.app/graphql" ||
    options.method !== "POST" ||
    new Headers(options.headers).get("authorization") !== secret ||
    !query.includes("organization")
  )
    return new Response(null, { status: 401 });
  const index = Number(variables.after ?? 0);
  const response = await hook(index);
  if (response) return response;
  const organization = { id: workspaceId };
  if (query.includes("project(id:"))
    return Response.json({ data: { organization, project: { id: variables.id } } });
  if (![current.id, current.identifier].includes(variables.id) || !query.includes("comments("))
    return Response.json({ errors: [{}] });
  const hasNextPage = index + 1 < pages.length;
  return Response.json({
    data: {
      organization,
      issue: {
        ...current,
        comments: {
          nodes: pages[index],
          pageInfo: { hasNextPage, endCursor: hasNextPage ? String(index + 1) : null },
        },
      },
    },
  });
}
async function send(method: string, route: string, body?: unknown, headers = {}) {
  const res = await fetch(`${base}/api/organizations/linear${route}`, {
    method,
    headers: { origin, cookie, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: res.status === 204 ? null : JSON.parse(await res.text()) };
}
async function check(
  method: string,
  route: string,
  status: number,
  body?: unknown,
  code?: string,
  headers = {},
) {
  const result = await send(method, route, body, headers);
  expect([route, result.status, result.data?.code]).toEqual([route, status, code]);
  if (code) expect(result.data).toEqual({ code });
  return result.data;
}
const post = (status = 201, code?: string, body = input()) =>
  check("POST", imports, status, body, code);
const comments = (task: string) => `${project(p)}/tasks/${task}/linear/comments`;
const get = (route: string) => check("GET", route, 200);
const role = (value: string) =>
  db`update forge.memberships set role=${value} where organization_id=${org}`;
const snapshot = () => db`select * from forge.tasks where organization_id=${org} order by id`;
beforeAll(async () => {
  await db`insert into forge.organizations(id,slug) values(${org},'linear'),(${other},'other-linear')`;
  await db`insert into forge.projects(id,organization_id,slug) values(${p},${org},'p'),(${q},${org},'q'),(${foreign},${other},'foreign')`;
  const provision = Bun.spawnSync([process.execPath, `${import.meta.dir}/dist/provision.js`], {
    env,
    stdin: Buffer.from(
      JSON.stringify({ ...credentials, name: "Linear", role: "admin", organizationSlug: "linear" }),
    ),
  });
  expect(provision.exitCode).toBe(0);
  server = await createApi(env, undefined, simulate);
  await server.app.listen(0, "127.0.0.1");
  base = await server.app.getUrl();
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(credentials),
  });
  cookie = res.headers.get("set-cookie")?.split(";")[0];
  await db`insert into forge.linear_connections values(${org},${workspace},'TEST')`;
});
beforeEach(async () => {
  current = issue();
  pages = [[]];
  calls = 0;
  hook = async () => {};
  workspaceId = workspace;
  await role("admin");
  await db`insert into forge.linear_mappings values(${org},${p},${remote}) on conflict (organization_id,project_id) do update set linear_project_id=excluded.linear_project_id`;
});
afterAll(async () => {
  await server?.close();
  await db.close();
});
test("LSAC46 C1 passed", async () => {
  for (const [method, route, body] of [
    ["POST", imports, input()],
    ["PUT", path, mapping],
    ["DELETE", path, undefined],
    ["GET", comments(id()), undefined],
  ] as const) {
    await check(method, route, 401, body, "unauthenticated", { cookie: "" });
  }
  expect(calls).toBe(0);
});
test("LSAC46 C2 passed", async () => {
  await check("PUT", path, 403, mapping, "forbidden", { origin: "" });
  expect(calls).toBe(0);
});
test("LSAC46 C3 passed", async () => {
  await check("DELETE", `${project(foreign)}/linear`, 404, undefined, "not_found");
  await check("POST", `${project(foreign)}/linear/imports`, 404, input(), "not_found");
  const denied = await fetch(
    `${base}/api/organizations/other-linear${project(foreign)}/linear/imports`,
    {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify(input()),
    },
  );
  expect(denied.status).toBe(404);
  expect(await denied.json()).toEqual({ code: "not_found" });
  expect(calls).toBe(0);
});
test("LSAC46 C4 passed", async () => {
  await role("operator");
  await check("PUT", path, 403, mapping, "forbidden");
  await check("DELETE", path, 403, undefined, "forbidden");
  await role("reader");
  await post(403, "forbidden");
  expect(calls).toBe(0);
});
test("LSAC46 C5 passed", async () => {
  const before = await snapshot();
  pages = [[], []];
  hook = async (n) => {
    if (n) await role("reader");
  };
  await post(403, "forbidden");
  const [membership] = await db`select * from forge.memberships where organization_id=${org}`;
  await role("admin");
  hook = async (n) => {
    if (n) await db`delete from forge.memberships where organization_id=${org}`;
  };
  try {
    await post(404, "not_found");
  } finally {
    await db`insert into forge.memberships ${db(membership)} on conflict do nothing`;
  }
  expect(await snapshot()).toEqual(before);
});
test("LSAC46 C6 passed", async () => {
  const before = await snapshot();
  pages = [[comment()], []];
  hook = async (n) => {
    if (n)
      return Response.json({
        data: {
          organization: { id: workspace },
          issue: {
            ...current,
            comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
        errors: [{ message: "partial", extensions: { code: "FORBIDDEN" } }],
      });
  };
  await post(502, "linear_error");
  expect(calls).toBe(2);
  expect(await snapshot()).toEqual(before);
  hook = async () => Response.json({ errors: [{}] });
  await check("PUT", path, 502, mapping, "linear_error");
  hook = async () =>
    Response.json({
      data: {
        organization: { id: workspace },
        issue: {
          ...current,
          comments: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "repeat" } },
        },
      },
    });
  await post(502, "linear_error");
});
test("LSAC46 C7 passed", async () => {
  pages = [[comment()]];
  await post();
  const before = await snapshot();
  hook = async () => {
    throw new DOMException("timeout", "TimeoutError");
  };
  await post(503, "linear_unavailable");
  current = issue();
  await post(503, "linear_unavailable");
  expect(await snapshot()).toEqual(before);
});
test("LSAC46 C8 passed", async () => {
  const before = await snapshot();
  hook = async () => {
    await db`delete from forge.linear_mappings where project_id=${p}`;
  };
  await post(409, "mapping_changed");
  expect(await snapshot()).toEqual(before);
});
test("LSAC46 C9 passed", async () => {
  const logs = [spyOn(console, "log"), spyOn(console, "warn"), spyOn(console, "error")];
  try {
    hook = async () => Response.json({ errors: [{ message: secret }] });
    await post(502, "linear_error");
    hook = async () => {};
    pages = [[{ ...comment(), body: secret }]];
    await post(502, "linear_error");
    expect(await db`select id from forge.artifacts where organization_id=${org}`).toHaveLength(0);
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(secret);
    expect(
      JSON.stringify([await snapshot(), await db`select * from forge.linear_connections`]),
    ).not.toContain(secret);
  } finally {
    for (const log of logs) log.mockRestore();
  }
});
test("LSAC46 C10 passed", async () => {
  for (const value of [remote, remote, id()]) {
    await check("PUT", path, 204, { linearProjectId: value });
    expect([
      ...(await db`select linear_project_id from forge.linear_mappings where project_id=${p}`),
    ]).toEqual([{ linear_project_id: value }]);
  }
  expect(calls).toBe(3);
});
test("LSAC46 C11 passed", async () => {
  await post();
  const before = await snapshot();
  current.project = { id: id() };
  await post(404, "not_found");
  hook = async () =>
    Response.json({ data: null, errors: [{ message: "Entity not found: Issue" }] });
  await post(404, "not_found");
  hook = async () => {};
  current.project = null;
  await post(404, "not_found");
  workspaceId = id();
  await check("PUT", path, 404, { linearProjectId: id() }, "not_found");
  current.project = { id: remote };
  await post(404, "not_found");
  workspaceId = workspace;
  await post(200);
  expect(await snapshot()).toEqual(before);
});
test("LSAC46 C12 passed", async () => {
  pages = [[comment()]];
  const task = await post();
  for (let n = 0; n < 2; n++) await check("DELETE", path, 204);
  expect((await get(comments(task.id))).items).toHaveLength(1);
  expect(await get(`${project(p)}/tasks/${task.id}`)).toEqual(task);
});
test("LSAC46 C13 passed", async () => {
  await check("DELETE", path, 204);
  await post(409, "linear_not_configured");
  await db`delete from forge.linear_connections where organization_id=${org}`;
  try {
    await check("PUT", path, 409, mapping, "linear_not_configured");
    expect(calls).toBe(0);
  } finally {
    await db`insert into forge.linear_connections values(${org},${workspace},'TEST')`;
  }
});
test("LSAC46 C14 passed", async () => {
  await check("DELETE", path, 400, {}, "invalid_input");
  for (const body of [
    { issueId: "https://linear.app/x" },
    { ...input(), token: "no" },
    { ...input(), extra: true },
  ])
    await check("POST", imports, 400, body, "invalid_input");
  await check("PUT", path, 400, { linearProjectId: "bad" }, "invalid_input");
  expect(calls).toBe(0);
});
test("LSAC46 C15 passed", async () => {
  await role("operator");
  pages = [[comment()]];
  const task = await post();
  expect(task).toEqual({
    id: expect.any(String),
    projectId: p,
    key: current.identifier,
    title: current.title,
    description: current.description,
  });
  expect(await get(`${project(p)}/tasks/${task.id}`)).toEqual(task);
  expect((await get(`${project(p)}/tasks?limit=100`)).items).toContainEqual(task);
  current = issue();
  current.description = " ";
  expect((await post()).description).toBeNull();
});
test("LSAC46 C16 passed", async () => {
  pages = [[comment()]];
  const task = await post(),
    saved = await get(comments(task.id));
  const edited = await check("PATCH", `${project(p)}/tasks/${task.id}`, 200, {
    key: "custom",
    title: "Local",
    description: "Editada",
  });
  pages = [[comment(), comment()]];
  current.identifier = "NEW-46";
  expect(await post(200, undefined, { issueId: current.id })).toEqual(edited);
  expect(await get(comments(task.id))).toEqual(saved);
});
test("LSAC46 C17 passed", async () => {
  const results = await Promise.all(
    [input(), { issueId: current.id }].map((body) => send("POST", imports, body)),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
  expect(results[0].data).toEqual(results[1].data);
  await check("PUT", `${project(q)}/linear`, 204, mapping);
  expect((await check("POST", `${project(q)}/linear/imports`, 201, input())).id).not.toBe(
    results[0].data.id,
  );
  expect(await db`select id from forge.tasks where linear_issue_id=${current.id}`).toHaveLength(2);
});
test("LSAC46 C18 passed", async () => {
  await check("POST", `${project(p)}/tasks`, 201, {
    key: current.identifier,
    title: current.title,
  });
  const before = await snapshot();
  await post(409, "duplicate");
  expect(await snapshot()).toEqual(before);
});
test("LSAC46 C19 passed", async () => {
  hook = async () =>
    Response.json({ errors: [{ extensions: { code: "RATELIMITED" } }] }, { status: 400 });
  await check("PUT", path, 503, mapping, "linear_unavailable");
  for (const status of [429, 500, 503]) {
    hook = async () => new Response(null, { status });
    await post(503, "linear_unavailable");
  }
  for (const status of [200, 401]) {
    hook = async () => new Response("invalid", { status });
    await post(502, "linear_error");
  }
  await db`update forge.linear_connections set secret_ref='ABSENT' where organization_id=${org}`;
  try {
    await post(503, "linear_unavailable");
  } finally {
    await db`update forge.linear_connections set secret_ref='TEST' where organization_id=${org}`;
  }
});
test("LSAC46 C20 passed", async () => {
  const root = {
      ...comment(),
      user: { id: id(), name: "Ana" },
      createdAt: "2026-11-30T12:00:00.000Z",
    },
    reply = { ...comment(), parentId: root.id };
  pages = [
    [root],
    [
      {
        ...root,
        id: root.id.toUpperCase(),
        user: { ...root.user, id: root.user.id.toUpperCase() },
      },
      { ...reply, parentId: root.id.toUpperCase() },
    ],
  ];
  const task = await post();
  const firstPage = await get(`${comments(task.id)}?limit=1`);
  expect(firstPage.nextCursor).toBe(root.id);
  const secondPage = await get(`${comments(task.id)}?after=${firstPage.nextCursor}`);
  expect(secondPage.items.map((entry: { id: string }) => entry.id)).toEqual([reply.id]);
  const { user, ...rest } = root;
  expect(await get(comments(task.id))).toEqual({
    items: [
      { ...rest, authorId: user.id, authorName: user.name },
      {
        id: reply.id,
        body: reply.body,
        createdAt: reply.createdAt,
        parentId: root.id,
        authorId: null,
        authorName: null,
      },
    ],
    nextCursor: null,
  });
});
test("LSAC46 C21 passed", async () => {
  const local = await check("POST", `${project(p)}/tasks`, 201, { key: "local" });
  const empty = await post();
  current = issue();
  const sameTime = Array.from({ length: 20 }, comment);
  const earliest = {
    ...comment(),
    id: "ffffffff-ffff-4fff-bfff-ffffffffffff",
    createdAt: "2025-01-01T01:00:00+01:00",
  };
  pages = [[...sameTime, earliest]];
  const task = await post(),
    route = comments(task.id);
  await role("reader");
  for (const t of [empty, local])
    expect(await get(comments(t.id))).toEqual({ items: [], nextCursor: null });
  const ids = [earliest.id, ...sameTime.map((c) => c.id).sort()],
    page = await get(route);
  expect(page.items.map((c: { id: string }) => c.id)).toEqual(ids.slice(0, 20));
  expect(page.nextCursor).toBe(ids[19]);
  const last = await get(`${route}?after=${page.nextCursor}`);
  expect(last.items.map((c: { id: string }) => c.id)).toEqual(ids.slice(20));
  expect(last.nextCursor).toBeNull();
  for (const query of [`after=${id()}`, "limit=0", "limit=101"])
    await check("GET", `${route}?${query}`, 400, undefined, "invalid_input");
  for (const limit of [1, 100])
    expect((await get(`${route}?limit=${limit}`)).items).toHaveLength(Math.min(limit, 21));
  await check("GET", route.replace(p, q), 404, undefined, "not_found");
});
test("LSAC46 C22 passed", async () => {
  const docs = (await Bun.file(`${import.meta.dir}/../../README.md`).text())
    .split("## Importar issues do Linear (LSAC-46)")[1]
    .split("\n## ")[0];
  for (const term of [
    "FORGE_LINEAR_",
    "linear_connections",
    "linearProjectId",
    "/linear/imports",
    "/linear/comments",
    "mapping_changed",
    "Rotação",
    "Reversão",
  ])
    expect(docs).toContain(term);
  const spec = await Bun.file(`${import.meta.dir}/openapi.json`).json();
  const root = "/api/organizations/{slug}/projects/{projectId}";
  for (const [suffix, method] of [
    ["/linear", "put"],
    ["/linear", "delete"],
    ["/linear/imports", "post"],
    ["/tasks/{taskId}/linear/comments", "get"],
  ])
    expect(spec.paths[root + suffix][method]).toBeDefined();
  const endpoint = spec.paths[`${root}/linear/imports`].post;
  expect(endpoint["x-roles"]).toEqual(["admin", "operator"]);
  expect(Object.keys(endpoint.responses)).toEqual([
    "200",
    "201",
    "400",
    "401",
    "403",
    "404",
    "409",
    "500",
    "502",
    "503",
  ]);
  expect(docs).toContain("bun run db:migrate");
  expect(docs).toContain("bun run test:db");
  expect(docs).toContain(
    "INSERT INTO forge.linear_connections (organization_id, workspace_id, secret_ref)",
  );
  expect(docs).toContain("FORGE_LINEAR_ACME_V2");
});
