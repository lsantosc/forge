import { sql, type SQL } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import type { Operation } from "@forge/contracts";
import { createHash } from "node:crypto";

export class CatalogError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
function required<T>(row: T | undefined): T {
  if (row === undefined) throw new CatalogError(404, "not_found");
  return row;
}
type Input = {
  linearProjectId?: string;
  issueId?: string;
  slug?: string;
  canonicalUrl?: string;
  key?: string;
  title?: string | null;
  description?: string | null;
  defaultRepositoryId?: string | null;
};
export type Context = { tx: BunSQLDatabase; organizationId: string; userId: string };
export type Params = { projectId?: string; repositoryId?: string; taskId?: string };
export const taskFields = sql`id,project_id as "projectId",key,title,description`;
export async function perform(
  { tx, organizationId: org }: Context,
  op: Operation,
  params: Params,
  body: Input,
  { limit, after }: { limit: number; after?: string },
) {
  const { projectId: p, repositoryId: r, taskId: t } = params;
  const project = sql`organization_id=${org} and id=${p}`;
  const repository = sql`organization_id=${org} and id=${r}`;
  const parent = sql`organization_id=${org} and project_id=${p}`;
  const link = sql`${parent} and repository_id=${r}`;
  const task = sql`${parent} and id=${t}`;
  const repoFields = sql`id,canonical_url as "canonicalUrl"`;

  const one = async (query: SQL) => required((await tx.execute(query))[0]);
  async function remove(query: SQL) {
    await one(sql`${query} returning 1`);
    return null;
  }
  async function list(query: SQL) {
    const items = await tx.execute(
      sql`${query} ${after ? sql`and id > ${after}` : sql.empty()} order by id limit ${limit + 1}`,
    );
    const more = items.length > limit;
    return { items: items.slice(0, limit), nextCursor: more ? items[limit - 1].id : null };
  }
  if (p && !["project", "renameProject", "deleteProject"].includes(op))
    await one(sql`select id from forge.projects where ${project} for key share`);
  switch (op) {
    case "projects":
      return list(sql`select id,slug from forge.projects where organization_id=${org}`);
    case "project":
      return one(sql`select id,slug from forge.projects where ${project}`);
    case "createProject":
      return one(
        sql`insert into forge.projects(organization_id,slug) values(${org},${body.slug}) returning id,slug`,
      );
    case "renameProject":
      return one(
        sql`update forge.projects set slug=${body.slug} where ${project} returning id,slug`,
      );
    case "deleteProject":
      return remove(sql`delete from forge.projects where ${project}`);
    case "repositories":
      return list(sql`select ${repoFields} from forge.repositories where organization_id=${org}`);
    case "repository":
      return one(sql`select ${repoFields} from forge.repositories where ${repository}`);
    case "createRepository":
      return one(
        sql`insert into forge.repositories(organization_id,canonical_url) values(${org},${body.canonicalUrl}) returning ${repoFields}`,
      );
    case "editRepository": {
      // Lock before checking links: the link FK needs a conflicting key-share lock.
      const current = await one(
        sql`select ${repoFields} from forge.repositories where ${repository} for update`,
      );
      if (current.canonicalUrl === body.canonicalUrl) return current;
      if (
        (
          await tx.execute(
            sql`select 1 from forge.project_repositories where organization_id=${org} and repository_id=${r} limit 1`,
          )
        ).length
      )
        throw new CatalogError(409, "in_use");
      return one(
        sql`update forge.repositories set canonical_url=${body.canonicalUrl} where ${repository} returning ${repoFields}`,
      );
    }
    case "deleteRepository":
      return remove(sql`delete from forge.repositories where ${repository}`);
    case "links":
      return list(
        sql`select ${repoFields} from forge.repositories where organization_id=${org} and id in (select repository_id from forge.project_repositories where ${parent})`,
      );
    case "link":
      await tx.execute(
        sql`insert into forge.project_repositories(organization_id,project_id,repository_id) values(${org},${p},${r}) on conflict do nothing`,
      );
      return null;
    case "unlink":
      return remove(sql`delete from forge.project_repositories where ${link}`);
    case "configuration":
      return one(
        sql`select (select repository_id from forge.project_defaults where ${parent}) as "defaultRepositoryId"`,
      );
    case "configure":
      if (body.defaultRepositoryId === null)
        await tx.execute(sql`delete from forge.project_defaults where ${parent}`);
      else
        await tx.execute(
          sql`insert into forge.project_defaults(organization_id,project_id,repository_id) values(${org},${p},${body.defaultRepositoryId}) on conflict(organization_id,project_id) do update set repository_id=excluded.repository_id`,
        );
      return body;
    case "disconnectLinear":
      await tx.execute(sql`delete from forge.linear_mappings where ${parent}`);
      return null;
    case "linearComments": {
      const row = await one(sql`select linear_comments from forge.tasks where ${task}`);
      const comments = (row.linear_comments ?? []) as { id: string }[];
      const start = after ? comments.findIndex(c => c.id === after.toLowerCase()) + 1 : 0;
      if (after && !start) throw new CatalogError(400, "invalid_input");
      const items = comments.slice(start, start + limit);
      return { items, nextCursor: start + limit < comments.length ? items[limit - 1].id : null };
    }
    case "tasks":
      return list(sql`select ${taskFields} from forge.tasks where ${parent}`);
    case "task":
      return one(sql`select ${taskFields} from forge.tasks where ${task}`);
    case "createTask":
      return one(
        sql`insert into forge.tasks(organization_id,project_id,key,title,description) values(${org},${p},${body.key},${body.title ?? null},${body.description ?? null}) returning ${taskFields}`,
      );
    case "editTask": {
      const fields = Object.entries(body).map(
        ([key, value]) => sql`${sql.identifier(key)}=${value}`,
      );
      return one(
        sql`update forge.tasks set ${sql.join(fields, sql`, `)} where ${task} returning ${taskFields}`,
      );
    }
    case "deleteTask":
      return remove(sql`delete from forge.tasks where ${task}`);
  }
}

export async function replay(
  { tx, organizationId: org, userId: user }: Context,
  path: string,
  key: string,
  body: Input,
  create: () => Promise<unknown>,
) {
  const hash = createHash("sha256")
    .update(JSON.stringify(body, Object.keys(body).sort()))
    .digest("hex");
  const lock = JSON.stringify([org, user, path, key]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`);
  await tx.execute(sql`delete from forge.idempotency_keys where expires_at<=statement_timestamp()`);
  const [saved] = await tx.execute(
    sql`select request_hash,response from forge.idempotency_keys where organization_id=${org} and user_id=${user} and path=${path} and key=${key}`,
  );
  if (saved) {
    if (saved.request_hash !== hash) throw new CatalogError(409, "idempotency_conflict");
    return saved.response;
  }
  const response = await create();
  await tx.execute(sql`insert into forge.idempotency_keys(organization_id,user_id,path,key,request_hash,response,expires_at)
 values(${org},${user},${path},${key},${hash},${JSON.stringify(response)}::text::jsonb,clock_timestamp()+interval '24 hours')`);
  return response;
}
