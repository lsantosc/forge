import { slug as organizationSlug } from "@forge/contracts";
import { memberships, organizations, projects } from "@forge/db";
import { fromNodeHeaders } from "better-auth/node";
import { and, eq } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import type { IncomingMessage } from "node:http";
import type { identity } from "./auth.js";

const grants = new Map([
  ["admin", ["read", "execute", "approve", "administer"]],
  ["operator", ["read", "execute", "approve"]],
  ["reader", ["read"]],
]);
const denied = (status: number, code: string) => ({ status, body: { code } });
const missing = () => denied(404, "not_found");

function projectScope(db: BunSQLDatabase, organizationId: string, action: string) {
  const tenant = eq(projects.organization_id, organizationId);
  const byId = (id: string) => and(tenant, eq(projects.id, id));
  return {
    organizationId,
    listProjects: () => db.select().from(projects).where(tenant),
    async findProject(id: string) {
      const [row] = await db.select().from(projects).where(byId(id));
      return row;
    },
    async renameProject(id: string, slug: string) {
      if (action !== "administer") throw new Error("Administrative action required");
      const [row] = await db.update(projects).set({ slug }).where(byId(id)).returning();
      return row;
    },
    async createProject(slug: string) {
      if (action !== "administer") throw new Error("Administrative action required");
      const [row] = await db
        .insert(projects)
        .values({ organization_id: organizationId, slug })
        .returning();
      return row;
    },
  };
}

export function authorization(
  auth: ReturnType<typeof identity>,
  db: BunSQLDatabase,
  origin: string,
) {
  return async <T = undefined>(
    req: IncomingMessage,
    slug: string,
    action: string | undefined,
    handle: (
      scope: ReturnType<typeof projectScope> & { tx: BunSQLDatabase; userId: string },
      payload: T | undefined,
    ) => Promise<unknown>,
    readPayload?: () => Promise<T>,
  ) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) return denied(401, "unauthenticated");
    if (req.method === "GET" ? action !== "read" : req.headers.origin !== origin)
      return denied(403, "forbidden");
    if (!organizationSlug.safeParse(slug).success) return denied(400, "invalid_input");
    // Never hold the transaction or membership lock while a client uploads.
    const payload = await readPayload?.();
    return db.transaction(async (tx) => {
      const [member] = await tx
        .select({ organizationId: memberships.organization_id, role: memberships.role })
        .from(memberships)
        .innerJoin(organizations, eq(organizations.id, memberships.organization_id))
        .where(and(eq(organizations.slug, slug), eq(memberships.user_id, session.user.id)))
        .for("share");
      if (!member) return missing();
      if (!action || !grants.get(member.role)?.includes(action)) return denied(403, "forbidden");
      const body = await handle(
        {
          ...projectScope(tx, member.organizationId, action),
          tx,
          userId: session.user.id,
        },
        payload,
      );
      return body === undefined ? missing() : { status: 200, body };
    });
  };
}
