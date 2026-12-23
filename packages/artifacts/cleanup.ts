import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { s3Artifacts } from "./s3.js";
import { ArtifactService } from "./index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
	console.error(JSON.stringify({ removed: 0, failed: 1 }));
	process.exit(1);
}
const client = new SQL(databaseUrl);
try {
	const result = await new ArtifactService(
		drizzle(client),
		s3Artifacts(process.env),
	).cleanup();
	console.log(JSON.stringify(result));
	if (result.failed) process.exitCode = 1;
} catch {
	console.error(JSON.stringify({ removed: 0, failed: 1 }));
	process.exitCode = 1;
} finally {
	await client.close();
}
