import { mkdtempSync, appendFileSync, cpSync, rmSync } from "node:fs";
import { expect, test, afterAll } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { eq } from "drizzle-orm";
import * as schema from "./schema.js";

const url = process.env.TEST_DATABASE_URL ?? "";
const name = process.env.FORGE_TEST_DB;
if (!name || !/^forge_test_[a-f0-9]{32}$/.test(name) || new URL(url).pathname !== `/${name}`)
  throw Error("Use bun run test:db");
const db = new SQL(url);
afterAll(() => db.close());
const run = (file: string, env: Record<string, string>) => {
  const result = Bun.spawnSync([process.execPath, `${import.meta.dir}/${file}.ts`], {
    env: { ...process.env, ...env },
  });
  return [result.exitCode, result.stdout.toString().trim(), result.stderr.toString().trim()];
};
const migrate = (target = url) => run("migrate", { DATABASE_URL: target });
const tables = async () =>
  (
    await db`select table_name from information_schema.tables where table_schema='forge' order by table_name`
  ).map((r: { table_name: string }) => r.table_name);
const uuid = () => crypto.randomUUID();

test("C3 - config and atomic rollback", async () => {
  expect(migrate("")).toEqual([1, "", "migration failed config"]);
  const dir = mkdtempSync(`${import.meta.dir}/.failure-`);
  try {
    cpSync(`${import.meta.dir}/migrations`, `${dir}/migrations`, {
      recursive: true,
    });
    cpSync(`${import.meta.dir}/migrate.ts`, `${dir}/migrate.ts`);
    appendFileSync(`${dir}/migrations/0000_forge.sql`, "\n--> statement-breakpoint\nSELECT 1/0;");

    expect(run(`${dir.split("/").pop()}/migrate`, { DATABASE_URL: url })).toEqual([
      1,
      "",
      "migration failed apply",
    ]);
    expect(await tables()).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("C4 - backup and restore pre-migration state", async () => {
  await db`create table sentinel (n integer)`;
  await db`insert into sentinel values (42)`;
  const target = new URL(url);
  const copy = `${name}_restore`;
  const env = {
    ...process.env,
    PGHOST: target.hostname,
    PGPORT: target.port || "5432",
    PGUSER: decodeURIComponent(target.username),
    PGPASSWORD: decodeURIComponent(target.password),
  };
  const dump = Bun.spawnSync(["pg_dump", "-Fc", "-d", name], { env });
  expect(dump.exitCode).toBe(0);
  await db`create database ${db(copy)}`;
  try {
    const restore = Bun.spawnSync(["pg_restore", "--exit-on-error", "-d", copy], {
      env,
      stdin: dump.stdout,
    });
    expect(restore.exitCode).toBe(0);
    target.pathname = `/${copy}`;
    const restored = new SQL(target.href);
    try {
      expect((await restored`select n from sentinel`)[0].n).toBe(42);
      expect(await restored`select * from forge_migrations.__drizzle_migrations`).toHaveLength(0);
      expect(migrate(target.href)).toEqual([0, "migration ok", ""]);
      expect(await restored`select * from forge_migrations.__drizzle_migrations`).toHaveLength(5);
    } finally {
      await restored.close();
    }
  } finally {
    await db`drop database ${db(copy)}`;
  }
});

test("C1 - empty installation", async () => {
  await db`drop schema forge_migrations cascade`;
  await db`drop table sentinel`;
  expect(await tables()).toHaveLength(0);
  expect(migrate()).toEqual([0, "migration ok", ""]);
  expect(await tables()).toEqual([
    "credential_refs",
    "events",
    "idempotency_keys",
    "leases",
    "memberships",
    "organizations",
    "project_defaults",
    "project_repositories",
    "projects",
    "repositories",
    "runs",
    "sessions",
    "steps",
    "tasks",
  ]);
});
test("C6 - missing test configuration", () =>
  expect(run("test-db", { TEST_DATABASE_URL: "", DATABASE_URL: url })).toEqual([
    1,
    "",
    "test:db missing TEST_DATABASE_URL",
  ]));
test("C6 - failing suite propagates case and exit status", () => {
  const dir = mkdtempSync(`${import.meta.dir}/.failure-`);
  try {
    cpSync(`${import.meta.dir}/test-db.ts`, `${dir}/test-db.ts`);
    appendFileSync(
      `${dir}/integration.test.ts`,
      'import {test,expect} from "bun:test"; test("sentinel failure",()=>expect(1).toBe(2));',
    );
    const [status, out, err] = run(`${dir.split("/").pop()}/test-db`, {
      TEST_DATABASE_URL: url,
    });
    expect(status).toBe(1);
    expect(`${out}${err}`).toContain("(fail) sentinel failure");
  } finally {
    rmSync(dir, { recursive: true });
  }
});
test("C9 - credentials never printed", () => {
  const invalid = new URL(url);
  invalid.password = uuid();
  invalid.port = "1";
  expect(migrate(invalid.href)).toEqual([1, "", "migration failed apply"]);
});

async function identity(id: string = uuid()) {
  await db`insert into auth."user"(id,email,name) values (${id},${`${id}@example.org`},'Test')`;
  return id;
}
function graph(slug: string) {
  const org = uuid(),
    project = uuid(),
    repo = uuid(),
    task = uuid(),
    run = uuid(),
    step = uuid(),
    session = uuid();
  const tenant = { organization_id: org };
  const scope = { ...tenant, project_id: project };
  const link = { ...scope, repository_id: repo };
  return {
    organizations: { id: org, slug },
    memberships: { ...tenant, user_id: "user", role: "admin" },
    projects: { ...tenant, id: project, slug: "app" },
    repositories: {
      ...tenant,
      id: repo,
      canonical_url: "https://git.example/org/repo",
    },
    credential_refs: { ...scope, id: uuid(), reference: uuid() },
    project_repositories: link,
    tasks: { ...scope, id: task, key: "T1" },
    runs: { ...link, id: run, task_id: task },
    steps: { ...tenant, id: step, run_id: run, position: 0 },
    sessions: { ...tenant, id: session, step_id: step },
    events: {
      ...tenant,
      id: uuid(),
      session_id: session,
      sequence: 0,
      type: "start",
    },
    leases: {
      ...tenant,
      step_id: step,
      runner_id: "worker",
      fencing_token: 1,
      expires_at: new Date(Date.now() + 60000),
    },
  };
}
const a = graph("alpha"),
  b = graph("beta");
type Table = keyof typeof a;
const insert = (table: Table, row: object, client = db) =>
  client`insert into forge.${client(table)} ${client(row)}`;
async function rejects(query: Promise<unknown>, code: string) {
  try {
    await query;
  } catch (error) {
    expect(error).toMatchObject({ errno: code });
    return;
  }
  throw Error(`expected ${code}`);
}
const fresh = (row: object) => ({ ...row, id: uuid() });
const org = a.organizations.id;
const project = uuid();
const repo = uuid();

test("C11 - reconnect and read only A", async () => {
  await identity("user");
  for (const g of [a, b])
    for (const table of Object.keys(g) as Table[]) await insert(table, g[table]);
  const connection = new SQL(url);
  try {
    const orm = drizzle(connection);
    for (const table of [
      schema.projects,
      schema.repositories,
      schema.memberships,
      schema.tasks,
      schema.runs,
      schema.steps,
      schema.sessions,
      schema.events,
      schema.leases,
      schema.credentialRefs,
      schema.projectRepositories,
    ]) {
      const rows = await orm.select().from(table).where(eq(table.organization_id, org));
      expect(rows).toHaveLength(1);
      expect(rows[0].organization_id).toBe(org);
    }
  } finally {
    await connection.close();
  }
});
test("C2 - rerun preserves history", async () => {
  const history = () => db`select * from forge_migrations.__drizzle_migrations`;
  const before = await history();
  expect(before).toHaveLength(5);
  expect(migrate()).toEqual([0, "migration ok", ""]);
  expect([...(await history())]).toEqual([...before]);
  expect(await db`select id from forge.events where id=${a.events.id}`).toHaveLength(1);
});
test("C12 - duplicate keys", async () => {
  for (const table of ["organizations", "projects", "repositories", "tasks"] as const)
    await rejects(insert(table, fresh(a[table])), "23505");
  await rejects(insert("memberships", { ...a.memberships, role: "reader" }), "23505");
  await rejects(insert("project_repositories", a.project_repositories), "23505");
  await insert("projects", { ...a.projects, id: project, slug: "second" });
  await insert("tasks", { ...fresh(a.tasks), project_id: project });
});
test("C13 - orphan and foreign parents on insert and update", async () => {
  const parents = {
    memberships: { user_id: await identity() },
    projects: { slug: "other" },
    repositories: { canonical_url: "https://git.example/org/new" },
    credential_refs: { reference: uuid() },
    project_repositories: {},
    tasks: { key: "T2" },
    runs: {},
    steps: { position: 2 },
    sessions: {},
    events: { sequence: 2 },
    leases: {},
  };
  for (const table of Object.keys(parents) as (keyof typeof parents)[]) {
    const row = a[table];
    for (const key of Object.keys(row).filter(
      (k) => k.endsWith("_id") && !["user_id", "runner_id"].includes(k),
    )) {
      const candidates = [uuid()];
      if (key !== "organization_id") candidates.push(Reflect.get(b[table], key));
      for (const value of candidates) {
        const patch = { [key]: value };
        const data = { ...row, ...parents[table], ...patch };
        if ("id" in data) data.id = uuid();
        await rejects(insert(table, data), "23503");
        await rejects(
          db`update forge.${db(table)} set ${db(patch)} where organization_id=${org} and ctid=(select ctid from forge.${db(table)} where organization_id=${org} limit 1)`,
          "23503",
        );
      }
    }
  }
});
test("C14 - required keys and optional project", async () => {
  for (const [table, row] of Object.entries(a)) {
    for (const key of Object.keys(row)) {
      if (table === "credential_refs" && key === "project_id") continue;
      await rejects(insert(table as Table, { ...row, [key]: null }), "23502");
    }
  }
  await rejects(insert("events", { ...fresh(a.events), sequence: 3, occurred_at: null }), "23502");
  await insert("credential_refs", { organization_id: org, reference: uuid() });
});
test("C15 - member roles", async () => {
  for (const role of ["admin", "operator", "reader"])
    await insert("memberships", {
      ...a.memberships,
      user_id: await identity(),
      role,
    });
  await rejects(
    insert("memberships", {
      ...a.memberships,
      user_id: await identity(),
      role: "owner",
    }),
    "23514",
  );
});
test("C16 - opaque references", () =>
  rejects(insert("credential_refs", { organization_id: org, reference: "invalid" }), "22P02"));
test("C17 - restricted deletion", async () => {
  await rejects(db`delete from forge.projects where id=${a.projects.id}`, "23503");
  await rejects(db`delete from forge.projects where id=${project}`, "23503");
  const free = uuid();
  await insert("projects", { ...a.projects, id: free, slug: "unused" });
  expect(await db`delete from forge.projects where id=${free} returning id`).toHaveLength(1);
});
test("C18 - canonical identity", async () => {
  for (const table of ["organizations", "projects"] as const)
    await rejects(insert(table, { ...fresh(a[table]), slug: "Forge" }), "23514");
  for (const canonical_url of [
    "http://git.example/a",
    "https://git..example/org/test",
    "https://git-.example/org/test",
    "https://git.-example/org/test",
    "https://git.example/a.git",
    "https://GIT.example/a",
    "https://git.example/a/",
    "https://u@git.example/a",
    "https://git.example/a?q",
    "https://git.example/a#ref",
  ])
    await rejects(insert("repositories", { organization_id: org, canonical_url }), "23514");
});
test("C19 - shared repository", async () => {
  await insert("project_repositories", {
    ...a.project_repositories,
    project_id: project,
  });
  expect(
    await db`select * from forge.project_repositories where repository_id=${a.repositories.id}`,
  ).toHaveLength(2);
});
test("C20 - same project required on both sides", async () => {
  await insert("repositories", {
    organization_id: org,
    id: repo,
    canonical_url: "https://git.example/org/second",
  });
  const link = { ...a.project_repositories, repository_id: repo };
  await insert("project_repositories", { ...link, project_id: project });
  const row = { ...fresh(a.runs), repository_id: repo };
  for (const project_id of [project, a.projects.id])
    await rejects(insert("runs", { ...row, project_id }), "23503");
  await insert("project_repositories", link);
  await insert("runs", row);
});
test("C21 - reference uniqueness", () =>
  rejects(insert("credential_refs", fresh(a.credential_refs)), "23505"));
const secondRun = fresh(a.runs);
test("C22 - multiple runs", async () => {
  await insert("runs", secondRun);
  expect(
    await db`select * from forge.runs where task_id=${a.tasks.id} and repository_id=${a.repositories.id}`,
  ).toHaveLength(2);
});
test("C23 - position per run", async () => {
  await rejects(insert("steps", fresh(a.steps)), "23505");
  await insert("steps", { ...fresh(a.steps), run_id: secondRun.id });
});
test("C24 - sequence per session", async () => {
  const session = fresh(a.sessions);
  await insert("sessions", session);
  await insert("events", { ...fresh(a.events), session_id: session.id });
  expect(
    await db`select id from forge.events where organization_id=${org} and sequence=0`,
  ).toHaveLength(2);
});
test("C25 - reject replay", () =>
  rejects(insert("events", { ...fresh(a.events), type: "other" }), "23505"));
test("C26 - parallel leases", async () => {
  const step = { ...fresh(a.steps), position: 1 };
  await insert("steps", step);
  await insert("leases", { ...a.leases, step_id: step.id });
  expect(
    await db`select * from forge.leases join forge.steps on step_id=steps.id where run_id=${a.runs.id}`,
  ).toHaveLength(2);
});
test("C27 - concurrent contenders", async () => {
  const step = { ...fresh(a.steps), position: 3 };
  await insert("steps", step);
  const other = new SQL(url);
  try {
    const results = await Promise.allSettled(
      [db, other].map((client, i) =>
        insert("leases", { ...a.leases, step_id: step.id, runner_id: String(i) }, client),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")?.reason.errno).toBe("23505");
    await db`update forge.leases set expires_at=now()-interval '1 second' where step_id=${step.id}`;
    expect(
      await db`select * from forge.leases where step_id=${step.id} and expires_at < now()`,
    ).toHaveLength(1);
    await rejects(insert("leases", { ...a.leases, step_id: step.id }), "23505");
  } finally {
    await other.close();
  }
});
test("C28 - lower bounds", async () => {
  await rejects(insert("steps", { ...fresh(a.steps), position: -1 }), "23514");
  await rejects(insert("events", { ...fresh(a.events), sequence: -1 }), "23514");
  await rejects(db`update forge.leases set fencing_token=0`, "23514");
});
test("C5 - PostgreSQL integration complete", async () =>
  expect((await db`select current_database() as name`)[0].name).toBe(name));

test("LSAC20 C28 - reject unknown identities", async () => {
  await rejects(insert("memberships", { ...a.memberships, user_id: uuid() }), "23503");
});
test("LSAC20 C30 - preserve linked accounts", async () => {
  await rejects(db`delete from auth."user" where id='user'`, "23503");
});
test("LSAC20 C29 - reconcile before validating FK", async () => {
  const copy = `${name}_legacy`;
  const target = new URL(url);
  target.pathname = `/${copy}`;
  const dir = mkdtempSync(`${import.meta.dir}/.legacy-`);
  await db`create database ${db(copy)}`;
  const legacy = new SQL(target.href);
  try {
    cpSync(`${import.meta.dir}/migrations`, `${dir}/migrations`, {
      recursive: true,
    });
    cpSync(`${import.meta.dir}/migrate.ts`, `${dir}/migrate.ts`);
    const journal = `${dir}/migrations/meta/_journal.json`;
    const meta = await Bun.file(journal).json();
    meta.entries = meta.entries.slice(0, 1);
    await Bun.write(journal, JSON.stringify(meta));
    expect(run(`${dir.split("/").pop()}/migrate`, { DATABASE_URL: target.href })[0]).toBe(0);
    await legacy`insert into forge.organizations(slug) values ('legacy')`;
    await legacy`insert into forge.projects(organization_id,slug) select id,'legacy' from forge.organizations`;
    await legacy`insert into forge.tasks(organization_id,project_id,key) select organization_id,id,'old-task' from forge.projects`;
    const { repositories, project_repositories, tasks, runs, steps, sessions, events } =
      graph("legacy");
    const [{ id: organization_id }] = await legacy`select id from forge.organizations`;
    const [{ id: project_id }] = await legacy`select id from forge.projects`;
    for (const [name, row] of Object.entries({
      repositories,
      project_repositories,
      tasks,
      runs,
      steps,
      sessions,
      events: { ...events, sequence: 7 },
    })) {
      const data = {
        ...row,
        organization_id,
        ...("project_id" in row ? { project_id } : {}),
      };
      await legacy`insert into forge.${legacy(name)} ${legacy(data)}`;
    }
    await legacy`insert into forge.memberships select id,'old','admin' from forge.organizations`;
    expect(migrate(target.href)).toEqual([1, "", "migration failed orphan_memberships"]);
    await legacy`insert into auth."user"(id,email,name) values ('a','a@example.org','A'),('b','b@example.org','B')`;
    await legacy`insert into forge.memberships select organizations.id, u.id,'reader' from forge.organizations cross join auth."user" u`;
    expect(migrate(target.href)).toEqual([1, "", "migration failed orphan_memberships"]);
    expect(await legacy`select * from forge.memberships`).toHaveLength(3);
    await legacy`insert into auth."user"(id,email,name) values ('old','c@example.org','C')`;
    expect(migrate(target.href)).toEqual([0, "migration ok", ""]);
    expect(await legacy`select * from forge.memberships`).toHaveLength(3);
    expect([
      ...(await legacy`select e.id,e.sequence::text,e.type,e.data,s.context,s.native_id from forge.sessions s join forge.events e on s.id=e.session_id`),
    ]).toEqual([
      {
        id: events.id,
        sequence: "7",
        type: "start",
        data: null,
        context: null,
        native_id: null,
      },
    ]);
    expect([
      ...(await legacy`select key,title,description from forge.tasks where key='old-task'`),
    ]).toEqual([{ key: "old-task", title: null, description: null }]);
    await rejects(
      legacy`insert into forge.memberships select id,'unknown','reader' from forge.organizations`,
      "23503",
    );
  } finally {
    await legacy.close();
    await db`drop database ${db(copy)}`;
    rmSync(dir, { recursive: true });
  }
});
