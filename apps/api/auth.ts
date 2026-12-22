import { SQL } from "bun";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle, type BunSQLDatabase } from "drizzle-orm/bun-sql";
import { account, session, user, verification } from "@forge/db";
import { z } from "zod";

const configuration = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  BETTER_AUTH_URL: z.url().refine((value) => {
    const url = new URL(value);
    return (
      value === url.origin &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  }),
  BETTER_AUTH_SECRET: z.string().trim().min(32),
});
export function connect(env: NodeJS.ProcessEnv) {
  const config = configuration.parse(env);
  const sql = new SQL(config.DATABASE_URL);
  return { config, sql, db: drizzle(sql) };
}
type Connection = ReturnType<typeof connect>;
export function identity(config: Connection["config"], db: BunSQLDatabase, localProvision = false) {
  return betterAuth({
    baseURL: config.BETTER_AUTH_URL,
    secret: config.BETTER_AUTH_SECRET,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: { account, session, user, verification },
    }),
    logger: { disabled: true },
    advanced: { ipAddress: { ipAddressHeaders: ["x-forge-peer"] } },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: { "/sign-in/email": { window: 60, max: 10 } },
    },
    emailAndPassword: { enabled: true, disableSignUp: !localProvision, autoSignIn: false },
  });
}
