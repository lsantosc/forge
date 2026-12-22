import { expect, test } from "bun:test";
import { basename } from "node:path";

const app = basename(process.cwd());

if (app === "api") {
  test("API requires configured credentials", () => {
    const result = Bun.spawnSync([process.execPath, "dist/index.js"], {
      env: { ...process.env, BETTER_AUTH_SECRET: "" },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toBe("api startup failed\n");
  });
} else
  test(`entrada compilada de ${app} identifica o app`, () => {
    const result = Bun.spawnSync([process.execPath, "dist/index.js"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(`${app}\n`);
  });
