import { sign } from "node:crypto";
import { sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { z } from "zod";

export const decimal = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .refine((v) => BigInt(v) <= 9223372036854775807n);
const local = z.guid().toLowerCase();
const repositoryIds = z
  .array(local)
  .min(1)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length);
export const selection = z.strictObject({
  installationId: decimal,
  repositoryIds,
});
const approval = z.strictObject({
  requestId: local,
  organizationId: local,
  accountId: decimal,
  repositoryIds,
});
export class Denied extends Error {}
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Denied();
}
type DB = BunSQLDatabase;
type Env = NodeJS.ProcessEnv;
export async function lock(tx: DB, id: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(${id}::bigint)`);
}
async function repositories(tx: DB, org: string, ids: string[]) {
  return tx.execute<{ id: string; canonical_url: string }>(
    sql`select id,canonical_url from forge.repositories where organization_id=${org} and id in (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`,`,
    )}) order by id for share`,
  );
}
export async function requestLink(tx: DB, org: string, input: unknown) {
  const { installationId: id, repositoryIds: ids } = selection.parse(input);
  await lock(tx, id);
  const rows = await repositories(tx, org, ids);
  if (rows.length !== ids.length) return;
  const [conflict] = await tx.execute(
    sql`select 1 from forge.github_installations where installation_id=${id} and (organization_id<>${org} or status='revoked')`,
  );
  requireMatch(!conflict);
  const [row] = await tx.execute(
    sql`insert into forge.github_requests(organization_id,installation_id,selection) values(${org},${id},${JSON.stringify([...rows])}::text::jsonb) returning id`,
  );
  return { requestId: row.id, status: "pending" };
}

function jwt(env: Env) {
  const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const data =
    encode({ alg: "RS256", typ: "JWT" }) +
    "." +
    encode({
      iat: now - 60,
      exp: now + 540,
      iss: decimal.parse(env.GITHUB_APP_ID),
    });
  return (
    data +
    "." +
    sign("RSA-SHA256", Buffer.from(data), env.GITHUB_APP_PRIVATE_KEY ?? "").toString("base64url")
  );
}
async function github(path: string, token?: string, body?: object) {
  const response = await fetch("https://api.github.com" + path, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(8000),
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "forge",
      ...(token ? { Authorization: "Bearer " + token } : {}),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (response.status === 404 || response.status === 422) throw new Denied();
  if (!response.ok) throw Error("unavailable");
  return (await response.json()) as Record<string, unknown>;
}
const remoteId = z.int().positive().transform(String);
const installation = z.object({
  id: remoteId,
  account: z.object({ id: remoteId }),
  suspended_at: z.nullable(z.string()),
});
async function verifyRepo(env: Env, app: string, id: string, account: string, url: string) {
  requireMatch(
    /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(url) &&
      !url.endsWith("/..") &&
      !url.endsWith("/."),
  );
  const path = "/repos/" + url.slice("https://github.com/".length);
  const link = installation.parse(await github(path + "/installation", app));
  requireMatch(link.id === id && link.account.id === account && link.suspended_at === null);
  // App JWTs cannot read private repository metadata.
  const repo = await github(path, env.GITHUB_METADATA_TOKEN);
  requireMatch(
    repo.html_url === url && z.object({ id: remoteId }).parse(repo.owner).id === account,
  );
  return remoteId.parse(repo.id);
}
export async function confirm(db: DB, env: Env, input: unknown) {
  const parsed = approval.safeParse(input);
  requireMatch(parsed.success);
  const { requestId, organizationId: org, accountId: account, repositoryIds: ids } = parsed.data;
  await db.transaction(async (tx) => {
    const [request] = await tx.execute(
      sql`select installation_id::text,selection::text from forge.github_requests where id=${requestId} and organization_id=${org}`,
    );
    requireMatch(request);
    const id = String(request.installation_id);
    await lock(tx, id);
    const changed = await tx.execute(
      sql`update forge.github_requests set consumed=true where id=${requestId} and not consumed returning id`,
    );
    requireMatch(changed.length);
    const rows = await repositories(tx, org, ids);
    requireMatch(
      rows.length === ids.length &&
        JSON.stringify([...rows].map((r) => [r.id, r.canonical_url])) ===
          JSON.stringify(
            z
              .array(z.object({ id: local, canonical_url: z.string() }))
              .parse(JSON.parse(String(request.selection)))
              .map((r) => [r.id, r.canonical_url]),
          ),
    );
    const app = jwt(env);
    const info = installation.parse(await github("/app/installations/" + id, app));
    requireMatch(info.id === id && info.account.id === account && info.suspended_at === null);
    const active = await tx.execute(
      sql`insert into forge.github_installations as i values(${id},${org},${account},'active') on conflict(installation_id) do update set status='active' where i.organization_id=excluded.organization_id and i.account_id=excluded.account_id and i.status<>'revoked' returning installation_id`,
    );
    requireMatch(active.length);
    await tx.execute(sql`delete from forge.github_grants where installation_id=${id}`);
    for (const row of rows) {
      const remote = await verifyRepo(env, app, id, account, row.canonical_url);
      await tx.execute(
        sql`insert into forge.github_grants values(${org},${id},${row.id},${remote},${row.canonical_url})`,
      );
    }
  });
}

export async function readGithubMetadata(
  db: DB,
  env: Env,
  organizationId: string,
  installationId: string,
  repositoryId: string,
) {
  try {
    const id = decimal.parse(installationId);
    return await db.transaction(async (tx) => {
      await lock(tx, id);
      const [grant] =
        await tx.execute(sql`select g.github_repo_id::text,g.canonical_url,i.account_id::text from forge.github_grants g
 join forge.github_installations i using(organization_id,installation_id)
 join forge.repositories r on r.organization_id=g.organization_id and r.id=g.repository_id and r.canonical_url=g.canonical_url
 where g.organization_id=${local.parse(organizationId)} and g.installation_id=${id} and g.repository_id=${local.parse(repositoryId)} and i.status='active' for share`);
      requireMatch(grant);
      const app = jwt(env),
        url = String(grant.canonical_url);
      const remote = await verifyRepo(env, app, id, String(grant.account_id), url);
      requireMatch(remote === grant.github_repo_id);
      const issued = await github("/app/installations/" + id + "/access_tokens", app, {
        repository_ids: [Number(remote)],
        permissions: { contents: "read" },
      });
      const expires = Date.parse(z.iso.datetime({ offset: true }).parse(issued.expires_at)),
        now = Date.now();
      requireMatch(expires > now && expires <= now + 3600000);
      const repo = await github("/repositories/" + remote, z.string().min(1).parse(issued.token));
      requireMatch(remoteId.parse(repo.id) === remote && repo.html_url === url);
      return {
        id: remote,
        canonicalUrl: url,
        private: z.boolean().parse(repo.private),
      };
    });
  } catch {
    throw Error("github_read_denied");
  }
}
