import { memberships, organizations, user } from "@forge/db";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { connect, identity } from "./auth.js";

const request = z.strictObject({
  email: z.email().toLowerCase(),
  name: z.string().trim().min(1).optional(),
  password: z.string().min(8).max(128).optional(),
  organizationSlug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  role: z.enum(["admin", "operator", "reader"]),
});
class Invalid extends Error {}
async function provision() {
  const parsed = request.safeParse(await Bun.stdin.json().catch(() => null));
  if (!parsed.success || process.argv.length !== 2) throw new Invalid("invalid_input");
  const { email, name, password, organizationSlug, role } = parsed.data;
  const connection = connect(process.env);
  try {
    return await connection.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${email},0))`);
      const [org] = await tx
        .select()
        .from(organizations)
        .where(eq(organizations.slug, organizationSlug));
      if (!org) throw new Invalid("organization_not_found");
      const [existing] = await tx.select({ id: user.id }).from(user).where(eq(user.email, email));
      let userId = existing?.id;
      if (!userId) {
        if (!name || !password) throw new Invalid("invalid_input");
        const auth = identity(connection.config, tx, true);
        const result = await auth.api.signUpEmail({ body: { name, password, email } });
        userId = result.user.id;
      } else if (name !== undefined || password !== undefined) throw new Invalid("invalid_input");
      const [membership] = await tx
        .select()
        .from(memberships)
        .where(and(eq(memberships.organization_id, org.id), eq(memberships.user_id, userId)))
        .for("update");
      if (membership) {
        if (membership.role !== role) throw new Invalid("role_conflict");
        return "unchanged";
      }
      await tx.insert(memberships).values({ organization_id: org.id, user_id: userId, role });
      return "created";
    });
  } finally {
    await connection.sql.close();
  }
}
try {
  console.log(JSON.stringify({ status: await provision() }));
} catch (error) {
  const invalid = error instanceof Invalid;
  console.error(JSON.stringify({ code: invalid ? error.message : "provision_failed" }));
  process.exitCode = invalid ? 2 : 1;
}
