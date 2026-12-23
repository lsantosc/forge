import { beforeEach, afterEach, test, expect } from "bun:test";
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { LocalSandboxProvider } from "./sandbox.js";
import type { SandboxRequest } from "@forge/contracts";

let dir: string, root: string, source: string, p: LocalSandboxProvider, req: SandboxRequest;
const url = "https://git.example/team/repo";
const id = () => crypto.randomUUID();
function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Forge",
      "-c",
      "user.email=test@example.org",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd },
  );
  if (r.exitCode) throw Error(r.stderr.toString());
  return r.stdout.toString().trim();
}
function provider(trusted = true, allowWorktree = false) {
  return new LocalSandboxProvider({
    root,
    trusted,
    allowWorktree,
    origins: [url],
    gitPath: `${dir}/git`,
  });
}
function manifest() {
  return `${root}/audit/${req.organizationId}/${req.attemptId}.json`;
}
function workspace(r = req) {
  return `${root}/work/${r.attemptId}`;
}
function cwd(r = req) {
  return `${workspace(r)}/checkout`;
}
beforeEach(() => {
  dir = realpathSync(mkdtempSync(`${tmpdir()}/forge33-`));
  root = `${dir}/root`;
  source = `${dir}/source`;
  git(dir, "init", "-b", "main", source);
  writeFileSync(`${source}/file`, "base");
  writeFileSync(`${source}/.gitignore`, "ignored\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "base");
  req = {
    organizationId: id(),
    runId: id(),
    repositoryId: id(),
    stepId: id(),
    attemptId: id(),
    canonicalUrl: url,
    baseSha: git(source, "rev-parse", "HEAD"),
  };
  git(source, "commit", "--allow-empty", "-m", "later");
  // Substitute only the transport, leaving real Git clone and checkout intact.
  writeFileSync(
    `${dir}/git`,
    `#!/bin/sh
exec git -c "url.file://${source}.insteadOf=${url}" -c protocol.file.allow=always "$@"
`,
    { mode: 0o700 },
  );
  p = provider();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
test("C1 - concurrent tasks", async () => {
  const [a, b] = await Promise.all([
    p.provision(req),
    p.provision({ ...req, runId: id(), stepId: id(), attemptId: id() }),
  ]);
  expect(a.branch).not.toBe(b.branch);
});
test("C2 - independent checkout", async () => {
  const b = { ...req, runId: id(), stepId: id(), attemptId: id() };
  await Promise.all([p.provision(req), p.provision(b)]);
  writeFileSync(`${cwd()}/file`, "changed");
  git(cwd(), "add", ".");
  git(cwd(), "commit", "-m", "change");
  git(cwd(), "tag", "private");
  expect(git(cwd(b), "status", "--porcelain")).toBe("");
  expect(git(cwd(b), "rev-parse", "HEAD")).toBe(b.baseSha);
  expect(git(cwd(b), "tag")).toBe("");
  expect(readFileSync(`${cwd(b)}/file`, "utf8")).toBe("base");
});
test("C3 - pin older commit", async () => {
  const a = await p.provision(req);
  expect(a.baseSha).toBe(req.baseSha);
  expect(git(cwd(), "rev-parse", "HEAD")).toBe(a.baseSha);
  expect(git(cwd(), "branch", "--show-current")).toBe(a.branch);
});
test("C4 - reject invalid bases", async () => {
  const { baseSha: omitted, ...missing } = req;
  await expect(p.provision(missing as SandboxRequest)).rejects.toThrow("invalid_base");
  for (const baseSha of [
    "",
    req.baseSha.slice(0, 8),
    "a".repeat(40),
    git(source, "rev-parse", "HEAD:file"),
  ])
    await expect(p.provision({ ...req, baseSha })).rejects.toThrow("invalid_base");
});
test("C5 - attempts", async () => {
  const b = { ...req, attemptId: id() };
  for (const r of [req, b])
    expect((await p.provision(r)).branch).toBe(`forge/${r.stepId}/${r.attemptId}`);
  for (const r of [req, b]) {
    expect(git(cwd(r), "branch", "--show-current")).toBe(`forge/${r.stepId}/${r.attemptId}`);
    expect(git(cwd(r), "rev-parse", "HEAD")).toBe(req.baseSha);
  }
});
test("C6 - exclusive manifest", async () => {
  const results = await Promise.allSettled([p.provision(req), provider().provision(req)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")?.reason.message).toBe("attempt_exists");
  const { canonicalUrl, ...fields } = req;
  expect(JSON.parse(readFileSync(manifest(), "utf8"))).toEqual({
    ...fields,
    version: 1,
    branch: `forge/${req.stepId}/${req.attemptId}`,
  });
  expect(lstatSync(manifest()).mode & 0o777).toBe(0o600);
});
test("C7 - reject before Git", async () => {
  writeFileSync(`${dir}/git`, `#!/bin/sh\ntouch '${dir}/called'\n`);
  for (const canonicalUrl of [
    source,
    "ssh://git.example/a",
    "https://token@git.example/team/repo",
    `${url}.evil`,
  ])
    await expect(p.provision({ ...req, canonicalUrl })).rejects.toThrow("invalid_origin");
  for (const canonicalUrl of [
    "https://user:secret@git.example/team/repo",
    "https://git.example/team/repo?token=secret",
    "file:///tmp/repo",
  ]) {
    const badConfig = new LocalSandboxProvider({
      root,
      trusted: true,
      origins: [canonicalUrl],
      gitPath: `${dir}/git`,
    });
    await expect(badConfig.provision({ ...req, canonicalUrl })).rejects.toThrow("invalid_origin");
  }
  expect(existsSync(`${dir}/called`)).toBe(false);
});
test("C8 - operator trust", async () => {
  await expect(provider(false).provision({ ...req, ...{ trusted: true } })).rejects.toThrow(
    "untrusted_execution",
  );
});
test("C9 - worktree opt-in", async () => {
  await expect(p.provision({ ...req, mode: "worktree" })).rejects.toThrow("worktree_disabled");
  await p.provision(req);
});
test("C10 - private worktree metadata", async () => {
  const other = { ...req, attemptId: id(), mode: "worktree" as const };
  const local = provider(true, true);
  await local.provision(req);
  await local.provision(other);
  for (const r of [req, other]) {
    const common = git(cwd(r), "rev-parse", "--path-format=absolute", "--git-common-dir");
    expect(realpathSync(common).startsWith(`${workspace(r)}/`)).toBe(true);
    expect(existsSync(`${common}/objects/info/alternates`)).toBe(false);
    const packs = readdirSync(`${common}/objects/pack`).filter((f) => f.endsWith(".pack"));
    expect(packs.length).toBeGreaterThan(0);
    for (const file of packs) expect(lstatSync(`${common}/objects/pack/${file}`).nlink).toBe(1);
  }
  expect(lstatSync(`${cwd(other)}/.git`).isFile()).toBe(true);
  git(cwd(), "tag", "private");
  expect(git(cwd(other), "tag")).toBe("");
});
test("C11 - direct argv", async () => {
  const { handle } = await p.provision(req);
  expect(
    await p.exec(handle, [
      "sh",
      "-c",
      'test "$PWD" = "$1" && test "$2" = "a ; *"',
      "cmd",
      cwd(),
      "a ; *",
    ]),
  ).toEqual({ exitCode: 0 });
  expect(await p.exec(handle, ["sh", "-c", "exit 7"])).toEqual({ exitCode: 7 });
});
test("C12 - spawn and signal", async () => {
  const { handle } = await p.provision(req);
  for (const args of [["forge-no-such-command"], ["sh", "-c", "kill -TERM $$"]])
    await expect(p.exec(handle, args)).rejects.toThrow("exec_failed");
});
test("C13 - snapshot and detached HEAD", async () => {
  const { handle } = await p.provision(req);
  git(cwd(), "checkout", "-b", "new");
  git(cwd(), "commit", "--allow-empty", "-m", "new");
  const snapshot = {
    baseSha: req.baseSha,
    headSha: git(cwd(), "rev-parse", "HEAD"),
    branch: "new",
    dirty: false,
  };
  expect(await p.checkpoint(handle)).toEqual(snapshot);
  git(cwd(), "checkout", "--detach");
  expect(await p.checkpoint(handle)).toEqual({ ...snapshot, branch: null });
});
test("C14 - dirty states", async () => {
  const { handle } = await p.provision(req);
  const dirty = async () => (await p.checkpoint(handle)).dirty;
  writeFileSync(`${cwd()}/ignored`, "x");
  expect(await dirty()).toBe(false);
  writeFileSync(`${cwd()}/file`, "x");
  expect(await dirty()).toBe(true);
  git(cwd(), "add", ".");
  expect(await dirty()).toBe(true);
  git(cwd(), "commit", "-m", "edit");
  expect(await dirty()).toBe(false);
  writeFileSync(`${cwd()}/fresh`, "x");
  expect(await dirty()).toBe(true);
});
test("C15 - busy", async () => {
  const { handle } = await p.provision(req);
  const running = p.exec(handle, ["sleep", "0.1"]);
  await expect(p.destroy(handle)).rejects.toThrow("workspace_busy");
  await expect(p.checkpoint(handle)).rejects.toThrow("workspace_busy");
  await expect(p.exec(handle, ["true"])).rejects.toThrow("workspace_busy");
  expect(await running).toEqual({ exitCode: 0 });
  await p.destroy(handle);
});
test("C16 - secret isolation", async () => {
  const { handle } = await p.provision(req);
  const previous = process.env.FORGE33_SECRET;
  process.env.FORGE33_SECRET = "sentinel33";
  try {
    expect(
      await p.exec(handle, [
        "sh",
        "-c",
        'echo sentinel33; echo sentinel33 >&2; test -z "$FORGE33_SECRET"',
      ]),
    ).toEqual({ exitCode: 0 });
    expect(readFileSync(manifest(), "utf8")).not.toContain("sentinel33");
    await expect(p.exec(handle, ["missing-sentinel33"])).rejects.toThrow(/^exec_failed$/);
  } finally {
    if (previous === undefined) delete process.env.FORGE33_SECRET;
    else process.env.FORGE33_SECRET = previous;
  }
});
test("C17 - repeated cleanup", async () => {
  const { handle } = await p.provision(req);
  await p.destroy(handle);
  expect(existsSync(workspace())).toBe(false);
  await p.destroy(handle);
});
test("C18 - swapped reservation", async () => {
  const { handle } = await p.provision(req);
  const b = { ...req, attemptId: id() };
  await p.provision(b);
  renameSync(workspace(), `${workspace()}.old`);
  symlinkSync(workspace(b), workspace());
  await expect(p.destroy(handle)).rejects.toThrow("unsafe_path");
  expect(readFileSync(`${cwd(b)}/file`, "utf8")).toBe("base");
});
test("C19 - no partial checkout", async () => {
  await expect(p.provision({ ...req, baseSha: "a".repeat(40) })).rejects.toThrow("invalid_base");
  expect(readdirSync(`${root}/work`)).toEqual([]);
  expect(existsSync(manifest())).toBe(false);
});
test("C20 - retry permission failure", async () => {
  const { handle } = await p.provision(req);
  const b = { ...req, attemptId: id() };
  await p.provision(b);
  chmodSync(`${root}/work`, 0o500);
  const error = await p
    .destroy(handle)
    .catch((error) => error)
    .finally(() => chmodSync(`${root}/work`, 0o700));
  expect(error.message).toBe("cleanup_failed");
  expect(error.attemptId).toBe(req.attemptId);
  expect(error.handle).toBe(handle);
  await p.destroy(error.handle);
  expect(existsSync(workspace())).toBe(false);
  expect(readFileSync(`${cwd(b)}/file`, "utf8")).toBe("base");
});
test("C21 - audit survives worktree cleanup", async () => {
  const local = provider(true, true);
  const { handle } = await local.provision({ ...req, mode: "worktree" });
  const bytes = readFileSync(manifest());
  await local.destroy(handle);
  expect(readFileSync(manifest())).toEqual(bytes);
  expect(existsSync(workspace())).toBe(false);
  await expect(local.provision(req)).rejects.toThrow("attempt_exists");
});
test("C22 - invalid handles", async () => {
  const { handle } = await p.provision(req);
  await expect(provider().destroy(handle)).rejects.toThrow("invalid_handle");
  for (const forged of [workspace(), "../../", {}])
    await expect(p.destroy(forged as typeof handle)).rejects.toThrow("invalid_handle");
  expect(existsSync(cwd())).toBe(true);
  await p.destroy(handle);
  await expect(p.checkpoint(handle)).rejects.toThrow("invalid_handle");
  await expect(p.exec(handle, ["true"])).rejects.toThrow("invalid_handle");
});
test("C23 - links and ancestor swaps", async () => {
  const { handle } = await p.provision(req);
  symlinkSync(source, `${cwd()}/external`);
  renameSync(`${root}/work`, `${root}/old`);
  symlinkSync(`${root}/old`, `${root}/work`);
  await expect(p.destroy(handle)).rejects.toThrow("unsafe_path");
  rmSync(`${root}/work`);
  renameSync(`${root}/old`, `${root}/work`);
  renameSync(workspace(), `${workspace()}.old`);
  renameSync(source, workspace());
  await expect(p.destroy(handle)).rejects.toThrow("unsafe_path");
  renameSync(workspace(), source);
  renameSync(`${workspace()}.old`, workspace());
  await p.destroy(handle);
  expect(readFileSync(`${source}/file`, "utf8")).toBe("base");
});

test("suppresses child and Git diagnostics on both output streams", () => {
  const wrapper = `${dir}/git`;
  writeFileSync(
    wrapper,
    readFileSync(wrapper, "utf8").replace("#!/bin/sh", "#!/bin/sh\necho sentinel33 >&2"),
  );
  const probe = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
    import {LocalSandboxProvider} from "./sandbox.ts"
    const p=new LocalSandboxProvider(${JSON.stringify({ root, trusted: true, origins: [url], gitPath: wrapper })})
    const {handle}=await p.provision(${JSON.stringify(req)})
    const result=await p.exec(handle,["sh","-c","echo sentinel33; echo sentinel33 >&2"])
    console.log(JSON.stringify(result))
    await p.destroy(handle)
  `,
    ],
    { cwd: import.meta.dir },
  );
  expect(probe.exitCode).toBe(0);
  expect(probe.stdout.toString().trim()).toEqual('{"exitCode":0}');
  expect(probe.stderr.toString()).toBe("");
});

test("audit permission failure exposes only a stable code", async () => {
  const { handle } = await p.provision(req);
  await p.destroy(handle);
  const audit = `${root}/audit/${req.organizationId}`;
  chmodSync(audit, 0);
  try {
    await expect(p.provision({ ...req, attemptId: id() })).rejects.toThrow(/^audit_failed$/);
  } finally {
    chmodSync(audit, 0o700);
  }
});
