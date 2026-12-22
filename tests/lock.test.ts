import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("recusa dependência já resolvida em outro workspace", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "forge-lock-"));
  try {
    mkdirSync(join(cwd, "apps/web"), { recursive: true });
    await Bun.write(join(cwd, "package.json"), "{}");
    const workspaces = {
      "": {},
      "apps/web": {},
      "packages/contracts": { dependencies: { zod: "4.6.7" } },
    };
    await Bun.write(join(cwd, "bun.lock"), JSON.stringify({ workspaces }));
    const check = () => Bun.spawnSync([process.execPath, resolve("scripts/check-lock.ts")], { cwd });
    const path = join(cwd, "apps/web/package.json");
    await Bun.write(path, "{}");
    expect(check().exitCode).toBe(0);
    await Bun.write(path, JSON.stringify(workspaces["packages/contracts"]));
    const result = check();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("apps/web/package.json: dependencies diverge");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
