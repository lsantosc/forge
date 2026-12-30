import {
  sandboxRequest,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxRequest,
} from "@forge/contracts";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { spawn } from "node:child_process";

interface Options {
  root: string;
  trusted: boolean;
  origins: readonly string[];
  allowWorktree?: boolean;
  gitPath?: string;
  signal?: AbortSignal;
}

function fail(code: string): never {
  throw new Error(code);
}
function inspect(path: string, error = "unsafe_path") {
  try {
    const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stats) return;
    return { stats, canonical: stats.isDirectory() && realpathSync(path) === path };
  } catch {
    fail(error);
  }
}
function directory(path: string, error = "unsafe_path") {
  const item = inspect(path, error);
  if (!item) return;
  const { stats, canonical } = item;
  if (!canonical) fail("unsafe_path");
  return {
    path,
    uid: Number(stats.uid),
    mode: Number(stats.mode),
    identity: `${stats.dev}:${stats.ino}`,
  };
}
type Directory = NonNullable<ReturnType<typeof directory>>;
function privateDir(path: string, error = "unsafe_path"): Directory {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") fail(error);
  }
  const dir = directory(path, error);
  if (!dir || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) fail("unsafe_path");
  if ((dir.mode & 0o700) !== 0o700) fail(error);
  return dir;
}
function verify(dir: Directory) {
  if (directory(dir.path)?.identity !== dir.identity) fail("unsafe_path");
}
interface Reservation {
  dir: Directory;
  attemptId: string;
  baseSha: string;
  state: "active" | "busy" | "cleanup" | "removed";
}

// Only plumbing output requested by the provider is captured. Never forward diagnostics.
async function run(cwd: string, home: string, argv: readonly string[], capture = false, signal?: AbortSignal) {
  const child = spawn(argv[0], argv.slice(1), {
    cwd,
    signal,
    env: {
      PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
      HOME: home,
      LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdio: ["ignore", capture ? "pipe" : "ignore", "ignore"],
  });
  let output = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    output += chunk;
  });
  const exitCode = await new Promise<number>((ok, reject) => {
    child.once("error", reject);
    child.once("close", (code) => (code === null ? reject(new Error("signal")) : ok(code)));
  });
  return { exitCode, output: output.trimEnd() };
}

export class LocalSandboxProvider implements SandboxProvider {
  private readonly reservations = new WeakMap<SandboxHandle, Reservation>();
  private readonly root: Directory;
  private readonly work: Directory;
  private readonly audit: Directory;
  private readonly options: Options;

  constructor(options: Options) {
    if (!isAbsolute(options.root) || resolve(options.root) !== options.root || options.root === "/")
      fail("unsafe_path");
    this.options = { ...options, origins: [...options.origins] };
    this.root = privateDir(options.root);
    this.work = privateDir(`${options.root}/work`);
    this.audit = privateDir(`${options.root}/audit`);
  }

  private async git(r: Reservation, cwd: string, args: string[], error: string, capture = false) {
    try {
      const result = await run(
        cwd,
        `${r.dir.path}/home`,
        [
          this.options.gitPath ?? "git",
          "-c",
          "http.followRedirects=false",
          "-c",
          "credential.helper=",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "protocol.allow=never",
          "-c",
          "protocol.https.allow=always",
          ...args,
        ],
        capture,
        this.options.signal,
      );
      if (result.exitCode === 0) return result.output;
    } catch {
      // Git diagnostics may contain secrets. Expose only the operation code.
    }
    return fail(error);
  }

  async provision(input: SandboxRequest) {
    if (this.options.trusted !== true) fail("untrusted_execution");
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input?.baseSha)) fail("invalid_base");
    const parsed = sandboxRequest.safeParse(input);
    if (!parsed.success) fail("invalid_request");
    const { canonicalUrl, mode, ...fields } = parsed.data;
    const { organizationId, attemptId, baseSha, stepId } = fields;
    if (
      !/^https:\/\/[a-z0-9.-]+(?:\/[^/?#\\\s]+)+$/.test(canonicalUrl) ||
      canonicalUrl.endsWith(".git") ||
      !this.options.origins.includes(canonicalUrl) ||
      !URL.canParse(canonicalUrl) ||
      new URL(canonicalUrl).href !== canonicalUrl
    )
      fail("invalid_origin");
    if (mode === "worktree" && this.options.allowWorktree !== true) fail("worktree_disabled");
    verify(this.root);
    verify(this.work);
    verify(this.audit);
    const audit = privateDir(`${this.audit.path}/${organizationId}`, "audit_failed");
    const manifest = `${audit.path}/${attemptId}.json`;
    if (inspect(manifest, "audit_failed")) fail("attempt_exists");
    const path = `${this.work.path}/${attemptId}`;
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (e) {
      fail((e as NodeJS.ErrnoException).code === "EEXIST" ? "attempt_exists" : "provision_failed");
    }
    const handle = Object.freeze({}) as SandboxHandle;
    const r: Reservation = { dir: privateDir(path), attemptId, baseSha, state: "cleanup" };
    this.reservations.set(handle, r);
    const branch = `forge/${stepId}/${attemptId}`;
    const clone = mode === "worktree" ? "repo" : "checkout";
    try {
      privateDir(`${path}/home`);
      await this.git(
        r,
        path,
        ["clone", "--no-local", "--no-checkout", "--", canonicalUrl, clone],
        "clone_failed",
      );
      const repo = `${path}/${clone}`;
      if ((await this.git(r, repo, ["cat-file", "-t", baseSha], "invalid_base", true)) !== "commit")
        fail("invalid_base");
      await this.git(
        r,
        repo,
        mode === "worktree"
          ? ["worktree", "add", "-b", branch, `${path}/checkout`, baseSha]
          : ["checkout", "-b", branch, baseSha],
        "checkout_failed",
      );
      if (
        (await this.git(r, `${path}/checkout`, ["rev-parse", "HEAD"], "invalid_base", true)) !==
        baseSha
      )
        fail("invalid_base");
      verify(this.root);
      verify(this.audit);
      verify(audit);
      const temp = `${audit.path}/${crypto.randomUUID()}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify({ version: 1, ...fields, branch }), {
          mode: 0o600,
          flag: "wx",
        });
        try {
          linkSync(temp, manifest);
        } finally {
          unlinkSync(temp);
        }
      } catch (e) {
        fail((e as NodeJS.ErrnoException).code === "EEXIST" ? "attempt_exists" : "audit_failed");
      }
      r.state = "active";
      return { handle, baseSha, branch };
    } catch (e) {
      await this.destroy(handle);
      throw e;
    }
  }

  private async use<T>(
    handle: SandboxHandle,
    operation: (r: Reservation, cwd: string) => Promise<T>,
  ) {
    const r = this.reservations.get(handle);
    if (r?.state === "busy") fail("workspace_busy");
    if (r?.state !== "active") fail("invalid_handle");
    verify(this.root);
    verify(this.work);
    verify(r.dir);
    const cwd = `${r.dir.path}/checkout`;
    if (!directory(cwd)) fail("unsafe_path");
    r.state = "busy";
    try {
      return await operation(r, cwd);
    } finally {
      r.state = "active";
    }
  }

  exec(handle: SandboxHandle, argv: readonly string[]) {
    return this.use(handle, async (r, cwd) => {
      try {
        if (
          !Array.isArray(argv) ||
          !argv.length ||
          argv.some((a) => typeof a !== "string" || a.includes("\0"))
        )
          fail("exec_failed");
        const { exitCode } = await run(cwd, `${r.dir.path}/home`, argv);
        return { exitCode };
      } catch {
        return fail("exec_failed");
      }
    });
  }

  checkpoint(handle: SandboxHandle) {
    return this.use(handle, async (r, cwd) => {
      const read = (...args: string[]) => this.git(r, cwd, args, "checkpoint_failed", true);
      const headSha = await read("rev-parse", "--verify", "HEAD");
      const branch = await read("branch", "--show-current");
      const status = await read("status", "--porcelain", "--untracked-files=normal");
      return { baseSha: r.baseSha, headSha, branch: branch || null, dirty: status.length > 0 };
    });
  }

  async destroy(handle: SandboxHandle) {
    const r = this.reservations.get(handle);
    if (!r) fail("invalid_handle");
    if (r.state === "busy") fail("workspace_busy");
    if (r.state === "removed") return;
    r.state = "cleanup";
    try {
      verify(this.root);
      verify(this.work);
      if (directory(r.dir.path, "cleanup_failed")) {
        verify(r.dir);
        rmSync(r.dir.path, { recursive: true });
      }
      r.state = "removed";
    } catch (e) {
      if (e instanceof Error && e.message === "unsafe_path") throw e;
      throw Object.assign(new Error("cleanup_failed"), { attemptId: r.attemptId, handle });
    }
  }
}
