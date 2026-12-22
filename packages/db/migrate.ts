import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("migration failed config");
  process.exit(1);
}
try {
  const client = new SQL(url);
  try {
    await migrate(drizzle(client), {
      migrationsFolder: `${import.meta.dir}/migrations`,
      migrationsSchema: "forge_migrations",
    });
  } finally {
    await client.close();
  }
  console.log("migration ok");
} catch {
  console.error("migration failed apply");
  process.exitCode = 1;
}
