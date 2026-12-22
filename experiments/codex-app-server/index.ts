import { mkdtempSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { session } from "./codex";
import { budget, report } from "./protocol";
import manifest from "./package.json";

const project = "forge17-" + crypto.randomUUID();
const compose = ["docker", "compose", "-p", project];
const root = mkdtempSync(join(tmpdir(), "forge17-"));
const dir = join(root, "fixture");
const profile = join(homedir(), ".codex-forge-spike");
const home = existsSync(profile) ? profile : join(root, "profile");
const results: Record<string, unknown> = {};
const versions: Record<string, string> = {};
const trace: string[] = [];
let within = budget();
const signal = new AbortController();
for (const name of ["SIGINT", "SIGTERM"] as const)
  process.on(name, () => signal.abort());
async function run(cmd: string[], cleanup = false) {
  if (!cleanup) signal.signal.throwIfAborted();
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
  });
  const kill = () => proc.kill("SIGKILL");
  if (!cleanup) signal.signal.addEventListener("abort", kill);
  try {
    const [code, text] = await within(
      Promise.all([proc.exited, new Response(proc.stdout).text()]),
    );
    if (code !== 0)
      throw new Error(
        cmd[0] === "docker" || cmd[0] === "codex" ? "prerequisite" : "failed",
      );
    return text.trim();
  } finally {
    signal.signal.removeEventListener("abort", kill);
    if (proc.exitCode === null) kill();
  }
}
function version(raw: string) {
  const value = raw.match(/\b\d+\.\d+\.\d+\b/)?.[0];
  assert(value);
  return value;
}
async function proof(id: string, fn: () => Promise<void>) {
  within = budget();
  try {
    await fn();
    results[id] = "ok";
  } catch (e) {
    results[id] = e;
  }
}
let started = false;
try {
  mkdirSync(dir);
  if (home !== profile) mkdirSync(home, { mode: 0o700 });
  await run(["git", "init", "-q", dir]);
  await proof("C3", async () => {
    versions.nestRuntime = version(await run([process.execPath, "auth.ts"]));
    assert.equal(versions.nestRuntime, Bun.version);
  });
  await proof("C2", async () => {
    versions.bun = Bun.version;
    for (const name of [
      "typescript",
      "@nestjs/core",
      "better-auth",
      "@temporalio/worker",
    ] as const) {
      const pkg = await Bun.file(
        "node_modules/" + name + "/package.json",
      ).json();
      assert.equal(pkg.version, manifest.dependencies[name]);
      versions[name] = version(pkg.version);
    }
    versions.codex = version(await run(["codex", "--version"]));
    versions.docker = version(
      await run(["docker", "version", "--format", "{{.Server.Version}}"]),
    );
    versions.compose = version(
      await run(["docker", "compose", "version", "--short"]),
    );
    started = true;
    await run([...compose, "up", "--wait", "-d"]);
    const temporal = await run([
      ...compose,
      "exec",
      "-T",
      "temporal",
      "temporal",
      "--version",
    ]);
    versions.temporal = version(temporal.split("Server ")[1]);
  });
  if (results.C2 === "ok")
    await proof("C4", async () => {
      const address = await run([...compose, "port", "temporal", "7233"]);
      assert(/^127\.0\.0\.1:\d+$/.test(address));
      versions.workerRuntime = version(
        await run([process.execPath, "worker.ts", address]),
      );
      assert.equal(versions.workerRuntime, Bun.version);
    });
  if (results.C3 === "ok" && results.C4 === "ok") results.C5 = "ok";
  signal.signal.throwIfAborted();
  await session(dir, home, results, signal.signal, trace);
} catch (e) {
  results.C6 = signal.signal.aborted ? new Error("cancelled") : e;
} finally {
  await proof("C17", async () => {
    if (started) {
      await run([...compose, "down", "-v", "--remove-orphans"], true);
      for (const cmd of [
        ["ps", "-aq"],
        ["volume", "ls", "-q"],
      ])
        assert.equal(
          await run(
            [
              "docker",
              ...cmd,
              "--filter",
              "label=com.docker.compose.project=" + project,
            ],
            true,
          ),
          "",
        );
    } else throw new Error("prerequisite");
  });
  rmSync(root, { recursive: true, force: true });

  const { rows, total, pendentes, code } = report(
    ["C2", "C3", "C4", "C5", "C6", "C9", "C10", "C11", "C12", "C13", "C17"],
    results,
  );
  for (const row of rows)
    console.log(
      JSON.stringify({
        ...row,
        ...(row.prova === "C2" ? { versions, project } : {}),
        ...(row.prova === "C6" && row.resultado === "ok"
          ? { conversation: "T1", turn: "U1", events: trace }
          : {}),
      }),
    );
  console.log(JSON.stringify({ total, pendentes }));
  process.exitCode = code;
}
