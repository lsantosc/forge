import { SQL } from "bun";

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  console.error("test:db missing TEST_DATABASE_URL");
  process.exit(1);
}
try {
  const admin = new SQL(url, { max: 1 });
  const name = `forge_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const target = new URL(url);
  target.pathname = `/${name}`;
  target.search = "";
  try {
    await admin`CREATE DATABASE ${admin(name)}`;
    try {
      for (const suite of [
        "./integration.test.ts",
        "../artifacts/integration.test.ts",
        "../../apps/api/auth.integration.test.ts",
        "../../apps/api/artifacts.integration.test.ts",
        "../../apps/api/catalog.integration.test.ts",
      ]) {
        const result = Bun.spawnSync(
          [process.execPath, "test", `${import.meta.dir}/${suite}`, "--timeout", "30000"],
          {
            env: {
              ...process.env,
              TEST_DATABASE_URL: target.href,
              DATABASE_URL: "",
              FORGE_TEST_DB: name,
              NO_COLOR: "1",
            },
            stdout: "inherit",
            stderr: "inherit",
          },
        );
        if (result.exitCode !== 0) {
          process.exitCode = 1;
          break;
        }
      }
    } finally {
      await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
    }
  } finally {
    await admin.close();
  }
} catch {
  console.error("test:db failed configuring isolated PostgreSQL database");
  process.exitCode = 1;
}
