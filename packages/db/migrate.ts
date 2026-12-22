import { SQL } from "bun";
import { BunSQLSession } from "drizzle-orm/bun-sql";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { PgDialect } from "drizzle-orm/pg-core";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("migration failed config");
  process.exit(1);
}
try {
  const client = new SQL(url);
  try {
    const config = {
      migrationsFolder: `${import.meta.dir}/migrations`,
      migrationsSchema: "forge_migrations",
    };
    const migrations = readMigrationFiles(config);
    const dialect = new PgDialect();
    const session = new BunSQLSession<SQL, Record<string, never>, Record<string, never>>(
      client,
      dialect,
      undefined,
    );
    // Commit the identity tables before validating legacy memberships.
    await dialect.migrate(migrations.slice(0, 2), session, config);
    if (migrations.length > 2) await dialect.migrate(migrations.slice(2), session, config);
  } finally {
    await client.close();
  }
  console.log("migration ok");
} catch (error) {
  const cause = error instanceof Error ? error.cause : error;
  const orphan =
    cause instanceof SQL.PostgresError &&
    cause.errno === "23503" &&
    cause.constraint === "memberships_user_id_user_id_fk";
  console.error(orphan ? "migration failed orphan_memberships" : "migration failed apply");
  process.exitCode = 1;
}
