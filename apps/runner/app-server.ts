import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentError } from "./registry.js";

export type Context = { cwd: string; home: string };
export type Id = number | string;
export type Fields = Record<string, unknown>;
export function object(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AgentError("protocol_error");
  return value as Fields;
}
export function identifier(value: unknown) {
  if (typeof value !== "string" || !value.trim())
    throw new AgentError("protocol_error");
  return value;
}

function signal(pid: number, sig: NodeJS.Signals | 0) {
  try {
    process.kill(pid, sig);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw new AgentError("cleanup_failed");
  }
}

// A shell may start a separate session. Capture descendants before the server
// exits and check Linux start times before sending signals to individual PIDs.
function linuxProcess(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    return { group: Number(fields[2]), start: fields[19] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new AgentError("cleanup_failed");
  }
}
function descendants(root: number) {
  const outside = new Map<number, string>();
  if (process.platform !== "linux") return outside;
  const pending = new Set([root]);
  for (const pid of pending) {
    const dir = `/proc/${pid}/task`;
    try {
      for (const tid of readdirSync(dir)) {
        const children = readFileSync(`${dir}/${tid}/children`, "utf8");
        for (const child of children.trim().split(/\s+/).map(Number)) {
          if (!child) continue;
          const processInfo = linuxProcess(child);
          if (!processInfo) continue;
          pending.add(child);
          if (processInfo.group !== root) outside.set(child, processInfo.start);
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT")
        throw new AgentError("cleanup_failed");
    }
  }
  return outside;
}

export class AppServer {
  private readonly child;
  private seq = 0;
  private closing?: Promise<void>;
  private readonly pending = new Map<
    number,
    { resolve: (v: Fields) => void; reject: (e: AgentError) => void }
  >();
  onMessage?: (method: string, params: Fields, id?: Id) => void;
  onFailure?: (error: AgentError) => void;
  constructor(
    { cwd, home }: Context,
    [file, ...args]: string[],
    private readonly timeout: number,
  ) {
    try {
      this.child = spawn(file, args, {
        cwd,
        detached: true,
        env: {
          HOME: home,
          CODEX_HOME: home,
          PATH: process.env.PATH,
          SHELL: "/bin/bash",
        },
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      throw new AgentError("provider_unavailable");
    }
    this.child.on("error", () => this.fail("provider_unavailable"));
    this.child.stdin.on("error", () => this.fail("process_exited"));
    this.child.stdout.on("error", () => this.fail("process_exited"));
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => {
      if (this.closing) return;
      try {
        this.receive(object(JSON.parse(line)));
      } catch {
        this.fail("protocol_error");
      }
    });
    lines.on("close", () => this.fail("process_exited"));
  }
  private receive(m: Fields) {
    const { id, method } = m;
    if (id !== undefined && typeof id !== "string" && typeof id !== "number")
      throw new AgentError("protocol_error");
    if (typeof method === "string") {
      if (this.onMessage) this.onMessage(method, object(m.params ?? {}), id);
      else if (id !== undefined) this.unsupported(id);
      return;
    }
    if (typeof id !== "number") throw new AgentError("protocol_error");
    const call = this.pending.get(id);
    if (!call) return;
    if (m.error)
      call.reject(
        new AgentError(
          object(m.error).code === -32601
            ? "unsupported_capability"
            : "rpc_error",
        ),
      );
    else call.resolve(object(m.result));
  }
  unsupported(id: Id) {
    this.send({ id, error: { code: -32601, message: "Unsupported method" } });
  }
  send(message: Fields) {
    if (this.closing) throw new AgentError("process_exited");
    try {
      this.child.stdin.write(JSON.stringify(message) + "\n");
    } catch {
      this.fail("process_exited");
      throw new AgentError("process_exited");
    }
  }
  async rpc(method: string, params: Fields, ms = this.timeout) {
    const id = ++this.seq;
    const timer = setTimeout(
      () => this.pending.get(id)?.reject(new AgentError("timeout")),
      ms,
    );
    try {
      return await new Promise<Fields>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }
  private fail(code: string) {
    if (this.closing) return;
    const error = new AgentError(code);
    for (const call of this.pending.values()) call.reject(error);
    this.onFailure?.(error);
    void this.close().catch(() => {});
  }
  close() {
    this.closing ??= this.stop();
    return this.closing;
  }
  private async stop() {
    for (const call of this.pending.values())
      call.reject(new AgentError("process_exited"));
    const pid = this.child.pid;
    if (!pid) return;
    let outside: Map<number, string>;
    try {
      outside = descendants(pid);
    } catch (e) {
      signal(-pid, "SIGKILL");
      throw e;
    }
    const signalTree = (sig: NodeJS.Signals | 0) => {
      let alive = signal(-pid, sig);
      for (const [child, start] of outside) {
        if (linuxProcess(child)?.start === start && signal(child, sig))
          alive = true;
        else outside.delete(child);
      }
      return alive;
    };
    for (const sig of ["SIGTERM", "SIGKILL"] as const) {
      try {
        if (!signalTree(sig)) return;
      } catch {
        await sleep(50);
        if (!signalTree(sig)) return;
      }
      const until = performance.now() + 3000;
      while (performance.now() < until) {
        await sleep(20);
        if (!signalTree(0)) return;
      }
    }
    throw new AgentError("cleanup_failed");
  }
}
