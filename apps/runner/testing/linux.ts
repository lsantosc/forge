import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Deliberately separate from bun test. Only an explicitly supplied test profile may spend quota.
const home = process.env.FORGE_TEST_CODEX_HOME;
if (!home) {
  console.error("auth_required");
  process.exit(2);
}
const dir = mkdtempSync(join(tmpdir(), "forge-check-"));
try {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "probe.ts")],
    target: "bun",
    outdir: dir,
  });
  if (!build.success) throw Error("build_failed");
  const child = Bun.spawn(
    [
      "docker",
      "run",
      "--rm",
      "--init",
      "-i",
      "--tmpfs",
      "/tmp:exec,mode=1777",
      "-v",
      dir + "/probe.js:/probe.js:ro",
      "forge-lsac30-check",
      "bun",
      "/probe.js",
    ],
    {
      stdin: Bun.file(join(home, "auth.json")),
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  process.exitCode = await child.exited;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
