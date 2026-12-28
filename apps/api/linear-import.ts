import { sql } from "drizzle-orm";
import { CatalogError, taskFields, type Context } from "./catalog.js";
import { readLinear, type LinearFetch } from "./linear.js";
import { linearMapping, linearImport } from "@forge/contracts";

const changed = () => new CatalogError(409, "mapping_changed");
async function configuration({ tx, organizationId }: Context, projectId: string) {
  const [project] = await tx.execute(
    sql`select id from forge.projects where organization_id=${organizationId} and id=${projectId} for key share`,
  );
  if (!project) throw new CatalogError(404, "not_found");
  const [connection] = await tx.execute(
    sql`select workspace_id,secret_ref,xmin::text as version from forge.linear_connections where organization_id=${organizationId} for share`,
  );
  const [mapping] = await tx.execute(
    sql`select linear_project_id,xmin::text as version from forge.linear_mappings where organization_id=${organizationId} and project_id=${projectId} for share`,
  );
  return { connection, mapping };
}

// Prepare under the first membership lock. The caller performs I/O only after commit.
export async function prepareLinear(
  scope: Context,
  projectId: string,
  op: "configureLinear" | "importLinear",
  body: unknown,
  env: NodeJS.ProcessEnv,
  request: LinearFetch,
) {
  const { organizationId, userId } = scope;
  const { connection, mapping } = await configuration(scope, projectId);
  if (!connection || (!mapping && op === "importLinear"))
    throw new CatalogError(409, "linear_not_configured");
  const project =
    op === "configureLinear"
      ? linearMapping.parse(body).linearProjectId.toLowerCase()
      : String(mapping.linear_project_id);
  const issueId = op === "importLinear" ? linearImport.parse(body).issueId : undefined;
  return async () => {
    const ref = String(connection.secret_ref);
    const key = /^[A-Z0-9_]+$/.test(ref) ? env[`FORGE_LINEAR_${ref}`] : undefined;
    const issue = await readLinear(request, key, String(connection.workspace_id), project, issueId);
    return async (current: Context) => {
      if (current.userId !== userId || current.organizationId !== organizationId)
        throw new CatalogError(403, "forbidden");
      const { tx } = current;
      if (!issue)
        await tx.execute(
          sql`select id from forge.projects where organization_id=${organizationId} and id=${projectId} for update`,
        );
      const latest = await configuration(current, projectId);
      if (
        latest.connection?.version !== connection.version ||
        latest.mapping?.version !== mapping?.version
      )
        throw changed();
      if (!issue) {
        await tx.execute(sql`insert into forge.linear_mappings(organization_id,project_id,linear_project_id)
      values(${organizationId},${projectId},${project}) on conflict (organization_id,project_id)
      do update set linear_project_id=excluded.linear_project_id`);
        return { status: 204, body: null };
      }
      const [created] =
        await tx.execute(sql`insert into forge.tasks(organization_id,project_id,key,title,description,linear_issue_id,linear_comments)
     values(${organizationId},${projectId},${issue.key},${issue.title},${issue.description},${issue.id},${JSON.stringify(issue.comments)}::text::jsonb)
     on conflict do nothing returning ${taskFields}`);
      if (created) return { status: 201, body: created };
      const [existing] = await tx.execute(
        sql`select ${taskFields} from forge.tasks where organization_id=${organizationId} and project_id=${projectId} and linear_issue_id=${issue.id}`,
      );
      if (!existing) throw new CatalogError(409, "duplicate");
      return { status: 200, body: existing };
    };
  };
}
