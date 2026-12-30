import { sql } from "drizzle-orm";
import {
  bigint,
  customType,
  jsonb,
  boolean,
  index,
  check,
  foreignKey,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

export const auth = pgSchema("auth");
const timestamps = () => ({
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});
const expires = () => timestamp("expires_at", { withTimezone: true }).notNull();
export const user = auth.table("user", {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text().unique().notNull(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text(),
  ...timestamps(),
});
const userId = () =>
  text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" });
export const session = auth.table(
  "session",
  {
    id: text().primaryKey(),
    userId: userId(),
    token: text().unique().notNull(),
    expiresAt: expires(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    ...timestamps(),
  },
  (t) => [index("session_user").on(t.userId)],
);
export const account = auth.table(
  "account",
  {
    id: text().primaryKey(),
    userId: userId(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      withTimezone: true,
    }),
    scope: text(),
    password: text(),
    ...timestamps(),
  },
  (t) => [index("account_user").on(t.userId)],
);
export const verification = auth.table(
  "verification",
  {
    id: text().primaryKey(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: expires(),
    ...timestamps(),
  },
  (t) => [index("verification_identifier").on(t.identifier)],
);

export const forge = pgSchema("forge");
const id = () => uuid().defaultRandom().primaryKey();
const slug = () => text().notNull();
const validSlug = (column: AnyPgColumn) =>
  check("slug_format", sql`${column} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`);
const ordinal = () => bigint({ mode: "bigint" }).notNull();

export const organizations = forge.table(
  "organizations",
  {
    id: id(),
    slug: slug().unique(),
  },
  (t) => [validSlug(t.slug)],
);

const tenant = () =>
  uuid()
    .notNull()
    .references(() => organizations.id, { onDelete: "restrict" });
const entity = () => ({ id: id(), organization_id: tenant() });
type Entity = { organization_id: AnyPgColumn; id: AnyPgColumn };
const scoped = (t: Entity) => unique().on(t.organization_id, t.id);
const parent = (t: Pick<Entity, "organization_id">, column: AnyPgColumn, to: Entity) =>
  foreignKey({
    name: `parent_${column.name}_fk`,
    columns: [t.organization_id, column],
    foreignColumns: [to.organization_id, to.id],
  }).onDelete("restrict");

export const memberships = forge.table(
  "memberships",
  {
    organization_id: tenant(),
    user_id: text()
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    role: text().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organization_id, t.user_id] }),
    check("member_role", sql`${t.role} in ('admin','operator','reader')`),
  ],
);

export const projects = forge.table("projects", { ...entity(), slug: slug() }, (t) => [
  scoped(t),
  validSlug(t.slug),
  unique().on(t.organization_id, t.slug),
]);

export const repositories = forge.table(
  "repositories",
  { ...entity(), canonical_url: text().notNull() },
  (t) => [
    scoped(t),
    unique().on(t.organization_id, t.canonical_url),
    check(
      "canonical_git_url",
      sql`${t.canonical_url} ~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(/[^/?#[:space:]]+)+$' AND ${t.canonical_url} !~ '[.]git$'`,
    ),
  ],
);

export const credentialRefs = forge.table(
  "credential_refs",
  {
    ...entity(),
    project_id: uuid(),
    reference: uuid().notNull(),
  },
  (t) => [parent(t, t.project_id, projects), unique().on(t.organization_id, t.reference)],
);

export const projectRepositories = forge.table(
  "project_repositories",
  {
    organization_id: tenant(),
    project_id: uuid().notNull(),
    repository_id: uuid().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organization_id, t.project_id, t.repository_id] }),
    parent(t, t.project_id, projects),
    parent(t, t.repository_id, repositories),
  ],
);

export const linearConnections = forge.table("linear_connections", {
  organization_id: uuid().primaryKey().references(() => organizations.id, { onDelete: "restrict" }),
  workspace_id: uuid().notNull(),
  secret_ref: text().notNull(),
});

export const linearMappings = forge.table(
  "linear_mappings",
  {
    organization_id: uuid().notNull().references(() => linearConnections.organization_id, { onDelete: "restrict" }),
    project_id: uuid().notNull(),
    linear_project_id: uuid().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organization_id, t.project_id] }),
    parent(t, t.project_id, projects),
  ],
);

export const tasks = forge.table(
  "tasks",
  {
    ...entity(),
    project_id: uuid().notNull(),
    key: text().notNull(),
    title: text(),
    description: text(),
    linear_issue_id: uuid(),
    linear_comments: jsonb(),
  },
  (t) => [
    parent(t, t.project_id, projects),
    unique().on(t.organization_id, t.project_id, t.id),
    unique().on(t.organization_id, t.project_id, t.key),
    unique("task_linear_issue_unique").on(t.organization_id, t.project_id, t.linear_issue_id),
    check("task_linear_snapshot", sql`(${t.linear_issue_id} is null and ${t.linear_comments} is null) or
      (${t.linear_issue_id} is not null and ${t.linear_comments} is not null and jsonb_typeof(${t.linear_comments}) = 'array')`),
  ],
);

export const runs = forge.table(
  "runs",
  {
    ...entity(),
    project_id: uuid().notNull(),
    task_id: uuid().notNull(),
    repository_id: uuid().notNull(),
  },
  (t) => [
    scoped(t),
    foreignKey({
      name: "run_task_fk",
      columns: [t.organization_id, t.project_id, t.task_id],
      foreignColumns: [tasks.organization_id, tasks.project_id, tasks.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "run_repo_fk",
      columns: [t.organization_id, t.project_id, t.repository_id],
      foreignColumns: [
        projectRepositories.organization_id,
        projectRepositories.project_id,
        projectRepositories.repository_id,
      ],
    }).onDelete("restrict"),
  ],
);

export const steps = forge.table(
  "steps",
  { ...entity(), run_id: uuid().notNull(), position: ordinal() },
  (t) => [
    scoped(t),
    parent(t, t.run_id, runs),
    unique().on(t.organization_id, t.run_id, t.position),
    check("step_position", sql`${t.position} >= 0`),
  ],
);

export const artifacts = forge.table(
  "artifacts",
  {
    ...entity(),
    step_id: uuid().notNull(),
    kind: text().notNull(),
    key: text().notNull(),
    sha256: text().notNull(),
    size: bigint({ mode: "number" }).notNull(),
    status: text().notNull(),
    object_key: text().notNull(),
    expires_at: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    scoped(t),
    parent(t, t.step_id, steps),
    unique().on(t.organization_id, t.step_id, t.kind, t.key),
    index("artifact_expiry").on(t.expires_at),
    check("artifact_kind", sql`${t.kind} in ('plan','diff','log','report','checkpoint')`),
    check("artifact_sha256", sql`${t.sha256} ~ '^[a-f0-9]{64}$'`),
    check("artifact_size", sql`${t.size} >= 0`),
    check("artifact_status", sql`${t.status} in ('pending','ready','expired','removed')`),
  ],
);

export const sessions = forge.table("sessions", { ...entity(), step_id: uuid().notNull() }, (t) => [
  scoped(t),
  parent(t, t.step_id, steps),
]);

export const events = forge.table(
  "events",
  {
    ...entity(),
    session_id: uuid().notNull(),
    sequence: ordinal(),
    type: text().notNull(),
    occurred_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    parent(t, t.session_id, sessions),
    unique().on(t.organization_id, t.session_id, t.sequence),
    check("event_sequence", sql`${t.sequence} >= 0`),
  ],
);

export const leases = forge.table(
  "leases",
  {
    organization_id: tenant(),
    step_id: uuid().notNull(),
    runner_id: text().notNull(),
    fencing_token: ordinal(),
    expires_at: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organization_id, t.step_id] }),
    parent(t, t.step_id, steps),
    check("positive_token", sql`${t.fencing_token} > 0`),
  ],
);

export const projectDefaults = forge.table(
  "project_defaults",
  {
    organization_id: tenant(),
    project_id: uuid().notNull(),
    repository_id: uuid().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organization_id, t.project_id] }),
    foreignKey({
      name: "default_link_fk",
      columns: [t.organization_id, t.project_id, t.repository_id],
      foreignColumns: [
        projectRepositories.organization_id,
        projectRepositories.project_id,
        projectRepositories.repository_id,
      ],
    }).onDelete("restrict"),
  ],
);

export const idempotencyKeys = forge.table(
  "idempotency_keys",
  {
    organization_id: tenant(),
    user_id: text().notNull(),
    path: text().notNull(),
    key: text().notNull(),
    request_hash: text().notNull(),
    response: jsonb().notNull(),
    expires_at: expires(),
  },
  (t) => [
    primaryKey({ columns: [t.organization_id, t.user_id, t.path, t.key] }),
    index("idempotency_expiry").on(t.expires_at),
  ],
);

export const runners = forge.table("runners", {
  ...entity(),
  token_sha256: customType<{ data: Buffer }>({ dataType: () => "bytea" })().notNull().unique(),
  session_id: uuid(),
  last_seen_at: timestamp({ withTimezone: true }),
  revoked_at: timestamp({ withTimezone: true }),
});
