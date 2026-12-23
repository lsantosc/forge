import { afterAll, beforeAll, expect, test, spyOn } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { CodexAdapter } from "../runner/codex";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { z } from "zod";
import { historyPage, slug, uuid, historyResponse } from "@forge/contracts";
import { appendEvents, sessionState, readHistory } from "@forge/db/history";
import { AgentRegistry } from "../runner/registry";
import { openRecorded, resumeRecorded } from "../runner/history";
import { createApi } from "./server";
import { openapi } from "./openapi";
const url = process.env.TEST_DATABASE_URL ?? "";
if (
  !/^forge_test_[a-f0-9]{32}$/.test(process.env.FORGE_TEST_DB ?? "") ||
  new URL(url).pathname !== `/${process.env.FORGE_TEST_DB}`
)
  throw Error("Use bun run test:db");
const sql = new SQL(url),
  db = drizzle(sql);
const origin = "https://history.example.org",
  email = "history@example.org",
  password = crypto.randomUUID();
const env = {
  ...process.env,
  DATABASE_URL: url,
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
};
let api: Awaited<ReturnType<typeof createApi>>,
  base: string,
  cookie: string,
  organizationId: string,
  stepId: string;
const options = () => ({
  organizationId,
  stepId,
  adapterId: "fake",
  adapterVersion: "1",
  agentVersion: "2",
  workspaceRef: "work-1",
});
const fixture = (
  events: unknown[] = [],
  client = db,
  secrets: string[] = [],
  capabilities: "resume"[] = ["resume"],
) => {
  const calls = { prompts: 0, consumed: 0, resumes: 0, disposed: 0 },
    registry = new AgentRegistry();
  let mismatch = false;
  function session(id: string) {
    return {
      id,
      async *prompt() {
        calls.prompts++;
        for (const e of events) {
          calls.consumed++;
          if (e instanceof Error) throw e;
          yield e as never;
        }
      },
      dispose: async () => {
        calls.disposed++;
      },
    };
  }
  registry.register({
    id: "fake",
    capabilities,
    open: async () => session(crypto.randomUUID()),
    resume: async (id) => {
      calls.resumes++;
      return session(mismatch ? "different" : id);
    },
  });
  return {
    calls,
    registry,
    open: () => openRecorded(client, registry, options(), secrets),
    resume: async (id: string, changes = {}, position?: bigint) =>
      resumeRecorded(
        client,
        registry,
        { ...options(), ...changes },
        id,
        secrets,
        position ?? (await sessionState(client, scope(id))).next,
      ),
    mismatch: () => {
      mismatch = true;
    },
  };
};
const scope = (sessionId: string) => ({ organizationId, sessionId });
async function read(id: string) {
  const result = await readHistory(db, scope(id), { limit: 100 });
  if (!result) throw Error("Missing history");
  return result;
}
const items = async (id: string) => (await read(id)).items;
const run = async (s: Awaited<ReturnType<typeof openRecorded>>, text = "hello") => {
  for await (const _ of s.prompt(text)) {
  }
};
const delta = (text: string) => ({ type: "text_delta", text });
const event = { type: "unknown", data: null } as const;
const write = (id: string, n: bigint) => appendEvents(db, scope(id), n, [event]);
async function login() {
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}
async function get(id: string, query = "", status = 200, tenant = "history", auth = cookie) {
  const res = await fetch(`${base}/api/organizations/${tenant}/sessions/${id}/history${query}`, {
    headers: { cookie: auth },
  });
  expect(res.status).toBe(status);
  const body = await res.json();
  if (status !== 200)
    expect(body).toEqual({
      code: (
        {
          400: "invalid_input",
          401: "unauthenticated",
          404: "not_found",
          500: "internal_error",
        } as Record<number, string>
      )[status],
    });
  return body;
}
beforeAll(async () => {
  [{ id: organizationId }] =
    await sql`insert into forge.organizations(slug) values('history') returning id`;
  const [{ id: p }] =
    await sql`insert into forge.projects(organization_id,slug) values(${organizationId},'app') returning id`;
  const [{ id: r }] =
    await sql`insert into forge.repositories(organization_id,canonical_url) values(${organizationId},'https://example.org/repo') returning id`;
  await sql`insert into forge.project_repositories(organization_id,project_id,repository_id) values(${organizationId},${p},${r})`;
  const [{ id: t }] =
    await sql`insert into forge.tasks(organization_id,project_id,key) values(${organizationId},${p},'t') returning id`;
  const [{ id: run }] =
    await sql`insert into forge.runs(organization_id,project_id,task_id,repository_id) values(${organizationId},${p},${t},${r}) returning id`;
  [{ id: stepId }] =
    await sql`insert into forge.steps(organization_id,run_id,position) values(${organizationId},${run},0) returning id`;
  const result = Bun.spawnSync([process.execPath, `${import.meta.dir}/dist/provision.js`], {
    env,
    stdin: Buffer.from(
      JSON.stringify({ email, password, name: "User", organizationSlug: "history", role: "admin" }),
    ),
  });
  expect(result.exitCode).toBe(0);
  api = await createApi(env);
  await api.app.listen(0, "127.0.0.1");
  base = await api.app.getUrl();
  cookie = await login();
});
afterAll(async () => {
  await api?.close();
  await sql.close();
});
test("LSAC31 C1 - fresh connection", async () => {
  const f = fixture(),
    a = await f.open(),
    b = await f.open();
  expect(a.id).not.toBe(b.id);
  const plain = new AgentRegistry();
  plain.register({
    id: "fake",
    capabilities: [],
    open: async () => ({ id: crypto.randomUUID(), async *prompt() {}, async dispose() {} }),
  });
  const empty = await openRecorded(db, plain, options(), []);
  expect((await sessionState(db, scope(empty.id))).context.capabilities).toEqual([]);
  const conn = new SQL(url);
  try {
    for (const s of [a, b]) {
      const state = await sessionState(drizzle(conn), scope(s.id));
      expect(state.nativeId).toBe(s.nativeId);
      expect(state.context).toEqual({
        adapterId: "fake",
        adapterVersion: "1",
        agentVersion: "2",
        workspaceRef: "work-1",
        capabilities: ["resume"],
      });
    }
  } finally {
    await conn.close();
  }
});
test("LSAC31 C2 - immutable opening", async () => {
  const f = fixture([{ type: "completed" }], db, [], []),
    a = await f.open();
  await run(a);
  await a.dispose();
  const fresh = fixture();
  await fresh.resume(a.id, { agentVersion: "3" });
  const h = await read(a.id);
  expect(h.session.context).toMatchObject({ agentVersion: "2", capabilities: [] });
  expect(h.items).toHaveLength(3);
  expect(h.items[2]).toMatchObject({
    type: "resumed",
    sequence: "2",
    data: { context: { agentVersion: "3", capabilities: ["resume"] } },
  });
});
test("LSAC31 C2 - restore Codex after registry restart", async () => {
  const root = realpathSync(mkdtempSync(`${tmpdir()}/forge31-`));
  const home = mkdtempSync(`${root}/profile-`),
    cwd = mkdtempSync(`${root}/work-`);
  const registry = () => {
    const r = new AgentRegistry();
    const adapter = new CodexAdapter(
      { home, cwd },
      [process.execPath, `${import.meta.dir}/../runner/testing/server.ts`],
      3000,
    );
    Object.defineProperty(adapter, "capabilities", { value: ["resume"] });
    r.register(adapter);
    return r;
  };
  const opts = { ...options(), adapterId: "codex" };
  try {
    const a = await openRecorded(db, registry(), opts, []);
    await a.dispose();
    const fresh = registry();
    await expect(fresh.resolve("codex").resume?.(a.nativeId)).rejects.toThrow("session_not_found");
    const b = await resumeRecorded(db, fresh, opts, a.id, [], 0n);
    try {
      expect(b.nativeId).toBe(a.nativeId);
      await run(b, "text");
      expect((await items(a.id)).map((e) => e.type)).toEqual([
        "resumed",
        "prompt",
        "text_delta",
        "text_delta",
        "completed",
      ]);
    } finally {
      await b.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("LSAC31 C3 - scoped resume", async () => {
  const f = fixture(),
    s = await f.open();
  await s.dispose();
  for (const changes of [
    { organizationId: crypto.randomUUID() },
    { stepId: crypto.randomUUID() },
    { workspaceRef: "else" },
    { adapterId: "else" },
  ])
    await expect(f.resume(s.id, changes)).rejects.toThrow("session_not_found");
  expect(f.calls.resumes).toBe(0);
  f.mismatch();
  await expect(f.resume(s.id)).rejects.toThrow("session_not_found");
  expect(f.calls.disposed).toBe(2);
  expect(await items(s.id)).toEqual([]);
});
test("LSAC31 C4 - legacy", async () => {
  const [{ id }] =
    await sql`insert into forge.sessions(organization_id,step_id) values(${organizationId},${stepId}) returning id`;
  await sql`insert into forge.events(organization_id,session_id,sequence,type) values(${organizationId},${id},7,'legacy')`;
  expect(await read(id)).toMatchObject({
    session: { context: null },
    items: [{ type: "unknown", sequence: "7", data: null }],
  });
  await expect(fixture().resume(id)).rejects.toThrow("session_not_found");
});
test("LSAC31 C5 - independent zero", async () => {
  for (let i = 0; i < 2; i++) {
    const s = await fixture().open();
    await run(s);
    expect((await items(s.id))[0]).toMatchObject({
      sequence: "0",
      type: "prompt",
      data: { message: { role: "user", text: "hello" } },
    });
  }
});
test("LSAC31 C6 - concurrent replay", async () => {
  const { id } = await fixture().open();
  const other = new SQL(url);
  try {
    const [a, b] = await Promise.all([
      write(id, 0n),
      appendEvents(drizzle(other), scope(id), 0n, [event]),
    ]);
    const [persisted] =
      await sql`select id from forge.events where session_id=${id} and sequence=0`;
    expect(a).toEqual([persisted.id]);
    expect(a).toEqual(b);
    expect(await write(id, 0n)).toEqual(a);
    expect(await items(id)).toHaveLength(1);
  } finally {
    await other.close();
  }
});
test("LSAC31 C7 - divergent content", async () => {
  const s = await fixture().open();
  await run(s);
  await expect(
    appendEvents(db, scope(s.id), 0n, [
      { type: "prompt", data: { message: { role: "user", text: "changed" } } },
    ]),
  ).rejects.toThrow("sequence_conflict");
  expect((await items(s.id))[0].data).toEqual({ message: { role: "user", text: "hello" } });
});
test("LSAC31 C7 - delta replay", async () => {
  const s = await fixture([delta("hello"), { type: "completed" }]).open();
  await run(s);
  const [line] = await sql`select id from forge.events where session_id=${s.id} and sequence=1`;
  expect(await appendEvents(db, scope(s.id), 1n, [{ type: "text_delta", data: null }])).toEqual([
    line.id,
  ]);
  expect(await items(s.id)).toHaveLength(3);
});
test("LSAC31 C8 - reject gaps", async () => {
  const { id } = await fixture().open();
  await expect(write(id, -1n)).rejects.toThrow("invalid_sequence");
  for (const n of [0n, 1n, 2n]) await write(id, n);
  await expect(write(id, 4n)).rejects.toThrow("invalid_sequence");
  await write(id, 3n);
  expect(await items(id)).toHaveLength(4);
});
test("LSAC31 C9 - storage unavailable", async () => {
  const conn = new SQL(url),
    f = fixture([], drizzle(conn)),
    s = await f.open();
  await conn.close();
  await expect(run(s)).rejects.toThrow("history_unavailable");
  expect(f.calls.prompts).toBe(0);
  expect(await items(s.id)).toHaveLength(0);
});
test("LSAC31 C9 - fail midstream", async () => {
  const f = fixture([delta("one"), delta("two"), { type: "completed" }]),
    s = await f.open();
  await sql`alter table forge.events add constraint stop_delta check(type<>'text_delta') not valid`;
  try {
    await expect(run(s)).rejects.toThrow("history_unavailable");
    expect(f.calls.consumed).toBe(1);
    expect((await items(s.id)).map((e) => [e.sequence, e.type])).toEqual([["0", "prompt"]]);
  } finally {
    await sql`alter table forge.events drop constraint stop_delta`;
  }
});
test("LSAC31 C10 - consolidate terminal", async () => {
  for (const type of ["completed", "failed", "cancelled"]) {
    const s = await fixture([delta("a"), delta("b"), { type, code: "agent_error" }]).open();
    await run(s);
    const rows = await items(s.id);
    expect(rows).toHaveLength(4);
    expect(rows[3]).toMatchObject({ type, data: { message: { role: "assistant", text: "ab" } } });
  }
  for (const events of [[], [Error("failure")]]) {
    const s = await fixture(events).open();
    await run(s);
    expect((await items(s.id))[1].data).toEqual({ code: "stream_error" });
  }
});
const interrupted = async () => {
  const f = fixture([delta("a"), delta("b")]),
    s = await f.open(),
    it = s.prompt("hello")[Symbol.asyncIterator]();
  await it.next();
  await it.next();
  await it.return?.();
  await s.dispose();
  return { f, id: s.id };
};
test("LSAC31 C11 - no partial text", async () => {
  const { id } = await interrupted();
  expect((await items(id)).map((e) => [e.type, e.data])).toEqual([
    ["prompt", { message: { role: "user", text: "hello" } }],
    ["text_delta", null],
    ["text_delta", null],
  ]);
});
test("LSAC31 C12 - allowlist", async () => {
  const events = [
    { type: "tool_started", itemId: "i", tool: "shell", args: "raw" },
    { type: "tool_completed", itemId: "i", tool: "shell", status: "declined", output: "raw" },
    { type: "approval_requested", requestId: "r", action: "read", other: 1 },
    { type: "failed", code: "arbitrary" },
  ];
  const s = await fixture(events).open();
  await run(s);
  expect((await items(s.id)).slice(1).map((e) => [e.type, e.data])).toEqual([
    ["tool_started", { itemId: "i", tool: "shell" }],
    ["tool_completed", { itemId: "i", tool: "shell", status: "declined" }],
    ["approval_requested", { requestId: "r", action: "read" }],
    ["failed", { code: "agent_error" }],
  ]);
});
test("LSAC31 C13 - future variant", async () => {
  const s = await fixture([
    delta("a"),
    { type: "future", payload: "raw" },
    { type: "completed" },
  ]).open();
  await run(s);
  expect((await items(s.id)).map((e) => [e.sequence, e.type, e.data])).toEqual([
    ["0", "prompt", { message: { role: "user", text: "hello" } }],
    ["1", "text_delta", null],
    ["2", "unknown", null],
    ["3", "completed", { message: { role: "assistant", text: "a" } }],
  ]);
});
test("LSAC31 C14 - scrub before SQL", async () => {
  const secret = crypto.randomUUID(),
    other = crypto.randomUUID(),
    logs: unknown[] = [],
    queries: unknown[] = [];
  const spies = (["log", "warn", "error", "info", "debug"] as const).map((k) =>
    spyOn(console, k).mockImplementation((...v) => {
      logs.push(v);
    }),
  );
  try {
    const conn = drizzle(sql, {
      logger: {
        logQuery(q, p) {
          queries.push([q, p]);
        },
      },
    });
    const f = fixture(
      [
        delta(`public ${secret.slice(0, 12)}`),
        delta(`${secret.slice(12)} Bearer ${other}`),
        { type: "approval_requested", requestId: "r", action: `token=${other}`, raw: secret },
        { type: secret },
        Error(secret),
      ],
      conn,
      [secret],
    );
    const s = await f.open();
    await run(
      s,
      "hello " +
        secret +
        " password=" +
        other +
        " https://me:" +
        other +
        "@example.org " +
        JSON.stringify({ api_key: other, SECRET: other, password: 'a"TAIL' }) +
        " /Users/alice/private.log /tmp/hidden.txt " +
        " ghp_" +
        other +
        " -----BEGIN PRIVATE KEY-----" +
        other +
        "-----END PRIVATE KEY-----",
    );
    const stored = await sql`select * from forge.events where session_id=${s.id}`;
    const response = await get(s.id);
    expect(queries.length).toBeGreaterThan(0);
    const artifact = JSON.stringify(response);
    expect(artifact).toContain("public [REDACTED]");
    expect(artifact).toContain("hello [REDACTED]");
    for (const value of [secret, other, "TAIL", "private.log", "hidden.txt"])
      expect(
        JSON.stringify([stored, queries, logs, artifact], (_, v) =>
          typeof v === "bigint" ? String(v) : v,
        ),
      ).not.toContain(value);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});
test("LSAC31 C15 - all members", async () => {
  const s = await fixture().open();
  for (const role of ["admin", "operator", "reader"]) {
    await sql`update forge.memberships set role=${role} where organization_id=${organizationId}`;
    expect(await get(s.id)).toEqual({
      session: { id: s.id, context: (await read(s.id)).session.context },
      items: [],
      nextCursor: null,
    });
  }
  await run(s);
  expect((await get(s.id)).items[0].data.message.text).toBe("hello");
});
test("LSAC31 C16 - no authentication", async () => {
  const id = crypto.randomUUID();
  await get(id, "", 401, "history", "");
  const expired = await login();
  await sql`update auth.session set expires_at=now()-interval '1 day' where user_id=(select id from auth."user" where email=${email})`;
  cookie = await login();
  await get(id, "", 401, "history", expired);
});
test("LSAC31 C17 - scoped pages", async () => {
  const s = await fixture().open();
  await run(s);
  await get(s.id, "", 404, "missing");
  const [{ id }] =
    await sql`select id from forge.sessions where organization_id<>${organizationId} limit 1`;
  await get(id, "", 404);
  await get(s.id, "?limit=1");
  const [m] =
    await sql`delete from forge.memberships where organization_id=${organizationId} returning *`;
  try {
    await get(s.id, "?after=0", 404);
  } finally {
    await sql`insert into forge.memberships ${sql(m)}`;
  }
});
test("LSAC31 C18 - safe error", async () => {
  const { id } = await fixture().open();
  await sql`alter table forge.events rename to unavailable_events`;
  try {
    await get(id, "", 500);
  } finally {
    await sql`alter table forge.unavailable_events rename to events`;
  }
});
test("LSAC31 C19 - schema", async () => {
  const spec = await Bun.file(`${import.meta.dir}/openapi.json`).json();
  expect(spec).toEqual(JSON.parse(JSON.stringify(openapi)));
  const op = spec.paths["/api/organizations/{slug}/sessions/{sessionId}/history"].get;
  expect(spec.openapi).toBe("3.1.0");
  const schema = (value: z.ZodType) =>
    JSON.parse(JSON.stringify(z.toJSONSchema(value, { io: "input", target: "draft-2020-12" })));
  expect(op.parameters.map((p: { schema: object }) => p.schema)).toEqual(
    [slug, uuid, historyPage.shape.limit, historyPage.shape.after].map(schema),
  );
  expect(op.responses[200].content["application/json"].schema).toEqual(schema(historyResponse));
  for (const [status, code] of [
    [400, "invalid_input"],
    [401, "unauthenticated"],
    [404, "not_found"],
    [500, "internal_error"],
  ] as const)
    expect(op.responses[status].content["application/json"].schema).toEqual(
      schema(z.strictObject({ code: z.enum([code]) })),
    );
  expect(Object.keys(op.responses)).toEqual(["200", "400", "401", "404", "500"]);
  expect(op.parameters.map((p: { name: string }) => p.name)).toEqual([
    "slug",
    "sessionId",
    "limit",
    "after",
  ]);
  const s = await fixture().open();
  await run(s);
  const body = await get(s.id);
  expect(historyResponse.parse(body)).toEqual(body);
});
test("LSAC31 C20 - internal identity", async () => {
  const events: unknown[] = [],
    f = fixture(events),
    s = await f.open();
  events.push(
    delta(s.nativeId),
    { type: "approval_requested", action: s.nativeId, requestId: "r" },
    { type: "completed" },
  );
  await run(s, s.nativeId);
  await s.dispose();
  await f.resume(s.id);
  const body = await get(s.id);
  expect(body.items.at(-1).type).toBe("resumed");
  expect(JSON.stringify(body)).not.toContain(s.nativeId);
});
test("LSAC31 C21 - cursor", async () => {
  const { id } = await fixture().open();
  await appendEvents(db, scope(id), 0n, Array(21).fill(event));
  const page = await get(id);
  expect(page.items.map((e: { sequence: string }) => e.sequence)).toEqual(
    Array.from({ length: 20 }, (_, i) => String(i)),
  );
  expect(page.nextCursor).toBe("19");
  expect(await get(id, "?after=19")).toMatchObject({
    items: [{ sequence: "20" }],
    nextCursor: null,
  });
  expect(await get(id, "?after=20")).toMatchObject({ items: [], nextCursor: null });
});
test("LSAC31 C22 - precise bigint", async () => {
  const s = await fixture().open();
  await run(s);
  const { id } = s;
  await sql`update forge.events set sequence=sequence+9007199254740993 where session_id=${id}`;
  const page = await get(id, "?after=9007199254740992&limit=1");
  expect(page.nextCursor).toBe("9007199254740993");
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({
    sequence: page.nextCursor,
    data: { message: { text: "hello" } },
  });
  await appendEvents(db, scope(id), 9007199254740995n, Array(99).fill(event));
  expect((await get(id, "?limit=100")).items).toHaveLength(100);
});
test("LSAC31 C23 - query rejection", async () => {
  const { id } = await fixture().open();
  for (const q of [
    "limit=0",
    "limit=101",
    "after=-1",
    "after=1.2",
    "after=9223372036854775808",
    "after=0&after=0",
    "bad=1",
  ])
    await get(id, `?${q}`, 400);
  await get("bad", "", 400);
});
test("LSAC31 C24 - atomic recovery", async () => {
  const { id, f } = await interrupted();
  await sql`alter table forge.events add constraint stop_resume check(type<>'resumed') not valid`;
  try {
    await expect(f.resume(id)).rejects.toThrow("history_unavailable");
    expect(await items(id)).toHaveLength(3);
  } finally {
    await sql`alter table forge.events drop constraint stop_resume`;
  }
  await f.resume(id);
  expect((await items(id)).slice(3)).toMatchObject([
    { type: "failed", sequence: "3", data: { code: "runner_interrupted" } },
    { type: "resumed", sequence: "4" },
  ]);
  expect((await items(id))[3].data).toEqual({ code: "runner_interrupted" });
});
test("LSAC31 C25 - confirmation replay", async () => {
  const { f, id } = await interrupted();
  const position = (await sessionState(db, scope(id))).next;
  await (await f.resume(id, {}, position)).dispose();
  const confirmed = await items(id);
  await (await f.resume(id, {}, position)).dispose();
  expect(await items(id)).toEqual(confirmed);
  expect((await items(id)).map((e) => e.type)).toEqual([
    "prompt",
    "text_delta",
    "text_delta",
    "failed",
    "resumed",
  ]);
  expect(f.calls.prompts).toBe(1);
  await (await f.resume(id)).dispose();
  expect((await items(id)).map((e) => e.type)).toEqual([
    "prompt",
    "text_delta",
    "text_delta",
    "failed",
    "resumed",
    "resumed",
  ]);
  await expect(f.resume(id, {}, position)).rejects.toThrow("sequence_conflict");
});
