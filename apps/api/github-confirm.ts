import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { confirm, Denied } from "./github.js";

try {
  if (process.argv.length !== 2) throw new Denied();
  const input = JSON.parse(await Bun.stdin.text());
  if (!process.env.DATABASE_URL) throw Error();
  const client = new SQL(process.env.DATABASE_URL);
  try {
    await confirm(drizzle(client), process.env, input);
  } finally {
    await client.close();
  }
  console.log(JSON.stringify({ status: "active" }));
} catch (error) {
  const denied = error instanceof Denied || error instanceof SyntaxError;
  console.error(JSON.stringify({ code: denied ? "invalid_input" : "unavailable" }));
  process.exitCode = denied ? 2 : 1;
}
