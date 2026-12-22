import { expect, test } from "bun:test";
import { basename } from "node:path";

const app = basename(process.cwd());

test(`entrada compilada de ${app} identifica o app`, () => {
  const result = Bun.spawnSync([process.execPath, "dist/index.js"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe(`${app}\n`);
});
