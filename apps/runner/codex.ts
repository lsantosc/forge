import type {
  AgentAdapter,
  AgentEvent,
  AgentSession,
  Capability,
} from "@forge/contracts";
import { realpathSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import {
  AppServer,
  type Context,
  type Fields,
  type Id,
  identifier,
  object,
} from "./app-server.js";
import { AgentError, type AgentRegistry } from "./registry.js";

const command = [
  "codex",
  "app-server",
  "-c",
  'cli_auth_credentials_store="file"',
];
const proven: readonly Capability[] = ["approval", "interrupt", "resume"];
export function registerCodex(registry: AgentRegistry, context: Context) {
  registry.register(new CodexAdapter(context));
}

export class CodexAdapter implements AgentAdapter {
  readonly id = "codex";
  readonly capabilities =
    process.platform === "linux" && process.arch === "arm64" ? proven : [];
  private readonly threads = new Map<string, "open" | "closed">();
  private readonly context: Context;
  constructor(
    context: Context,
    private readonly executable = command,
    private readonly timeout = 120000,
  ) {
    try {
      const home = realpathSync(context.home);
      const cwd = realpathSync(context.cwd);
      const profile = statSync(home);
      if (
        !profile.isDirectory() ||
        (profile.mode & 0o077) !== 0 ||
        home === cwd ||
        home.startsWith(cwd + sep) ||
        cwd.startsWith(home + sep)
      )
        throw new AgentError("auth_required");
      this.context = { cwd, home };
    } catch {
      throw new AgentError("auth_required");
    }
  }
  open() {
    return this.connect();
  }
  // Only the runner can supply a session resolved from its authorized scope.
  async resumeStored(state: Awaited<ReturnType<typeof import("@forge/db/history").sessionState>>) {
    if (state.context.adapterId !== this.id)
      throw new AgentError("session_not_found");
    if (this.threads.has(state.nativeId)) return this.resume(state.nativeId);
    this.threads.set(state.nativeId, "closed");
    try {
      return await this.resume(state.nativeId);
    } catch (error) {
      if (this.threads.get(state.nativeId) === "closed") this.threads.delete(state.nativeId);
      throw error;
    }
  }
  async resume(id: string) {
    if (!this.threads.has(id)) throw new AgentError("session_not_found");
    if (this.threads.get(id) === "open") throw new AgentError("session_busy");
    this.threads.set(id, "open");
    try {
      return await this.connect(id);
    } catch (e) {
      this.threads.set(id, "closed");
      throw e;
    }
  }
  private async connect(threadId?: string) {
    const server = new AppServer(this.context, this.executable, this.timeout);
    try {
      await server.rpc("initialize", {
        clientInfo: { name: "forge", version: "0.1.0" },
        capabilities: { experimentalApi: false },
      });
      server.send({ method: "initialized" });
      const { account } = await server.rpc("account/read", {
        refreshToken: false,
      });
      if (!account || object(account).type !== "chatgpt")
        throw new AgentError("auth_required");
      const options = {
        cwd: this.context.cwd,
        sandbox: "read-only",
        approvalPolicy: "on-request",
        threadId,
      };
      const { thread, approvalPolicy, approvalsReviewer, sandbox } =
        await server.rpc(threadId ? "thread/resume" : "thread/start", options);
      if (
        approvalPolicy !== "on-request" ||
        approvalsReviewer !== "user" ||
        object(sandbox).type !== "readOnly"
      )
        throw new AgentError("protocol_error");
      const id = identifier(object(thread).id);
      if (threadId && (threadId !== id || (object(thread).cwd !== undefined && object(thread).cwd !== this.context.cwd)))
        throw new AgentError("session_not_found");
      if (!threadId && this.threads.has(id))
        throw new AgentError("session_busy");
      this.threads.set(id, "open");
      return new CodexSession(id, server, this.context.cwd, () =>
        this.threads.set(id, "closed"),
      );
    } catch (e) {
      await server.close();
      throw e;
    }
  }
}

const tools = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
  "imageView",
  "imageGeneration",
]);
function safe(text: unknown): text is string {
  return (
    typeof text === "string" &&
    !!text.trim() &&
    text.length <= 2048 &&
    !/[\p{Cc}\p{Cf}]|bearer |password|secret|token|api[_-]?key|sk-/iu.test(text)
  );
}
function action(
  method: string,
  p: Fields,
  item: Fields | undefined,
  cwd: string,
) {
  if (!item || method !== "item/" + item.type + "/requestApproval") return;
  if (
    item.type === "commandExecution" &&
    p.cwd === cwd &&
    (!p.kind || p.kind === "command") &&
    !p.networkApprovalContext &&
    (item.command === undefined || item.command === p.command) &&
    safe(p.command)
  ) {
    return p.command;
  }
  if (
    item.type === "fileChange" &&
    !p.grantRoot &&
    Array.isArray(item.changes)
  ) {
    const paths = item.changes.flatMap((change) => {
      const { path, kind } = object(change);
      const target = kind && object(kind).move_path;
      return target ? [path, target] : [path];
    });
    if (
      paths.length &&
      paths.every(
        (path) =>
          safe(path) && !relative(cwd, resolve(cwd, path)).startsWith(".."),
      )
    )
      return JSON.stringify(paths);
  }
}

class Turn {
  id?: string;
  early: Array<[string, Fields, Id?]> = [];
  completedItems = new Set<string>();
  items = new Map<string, Fields>();
  requests = new Map<string, { id: Id; itemId: string }>();
  settled = Promise.withResolvers<void>();
  queue: AgentEvent[] = [];
  wake?: () => void;
  stopping?: Promise<void>;
  done = false;
  emit(event: AgentEvent) {
    this.queue.push(event);
    this.wake?.();
  }
}
class CodexSession implements AgentSession {
  private active?: Turn;
  private closing?: Promise<void>;
  constructor(
    readonly id: string,
    private server: AppServer,
    private cwd: string,
    private release: () => void,
  ) {
    server.onMessage = (method, p, id) => this.receive(method, p, id);
    server.onFailure = (e) => {
      void this.close(e.code).catch(() => {});
    };
  }
  async *prompt(text: string): AsyncGenerator<AgentEvent, void> {
    if (this.closing) throw new AgentError("session_closed");
    if (this.active) throw new AgentError("session_busy");
    const turn = new Turn();
    this.active = turn;
    try {
      try {
        const result = await this.server.rpc("turn/start", {
          threadId: this.id,
          input: [{ type: "text", text, text_elements: [] }],
        });
        turn.id = identifier(object(result.turn).id);
        for (const msg of turn.early) this.receive(...msg);
        turn.early = [];
      } catch (e) {
        if (!this.closing) {
          const code = e instanceof AgentError ? e.code : "protocol_error";
          if (code === "rpc_error" || code === "unsupported_capability")
            this.finish(turn, { type: "failed", code });
          else await this.close(code).catch(() => {});
        }
      }
      while (!turn.done || turn.queue.length) {
        const next = turn.queue.shift();
        if (next) yield next;
        else
          await new Promise<void>((resolve) => {
            turn.wake = resolve;
          });
      }
    } finally {
      if (this.active === turn) await this.interrupt();
    }
  }
  private finish(turn: Turn, event: AgentEvent) {
    if (this.active !== turn) return;
    this.active = undefined;
    turn.done = true;
    turn.settled.resolve();
    turn.requests.clear();
    turn.emit(event);
  }
  private receive(method: string, p: Fields, id?: Id) {
    const t = this.active;
    if (!t || p.threadId !== this.id || this.closing) {
      if (id !== undefined && !this.closing) this.server.unsupported(id);
      return;
    }
    if (!t.id) {
      t.early.push([method, p, id]);
      return;
    }
    if (method === "serverRequest/resolved") {
      for (const [key, pending] of t.requests)
        if (pending.id === p.requestId) t.requests.delete(key);
      return;
    }
    const terminal = method === "turn/completed" ? object(p.turn) : undefined;
    if ((terminal?.id ?? p.turnId) !== t.id) {
      if (id !== undefined) this.server.unsupported(id);
      return;
    }
    if (id !== undefined) {
      if (
        ![
          "item/commandExecution/requestApproval",
          "item/fileChange/requestApproval",
        ].includes(method)
      )
        return this.server.unsupported(id);
      const itemId = identifier(p.itemId);
      const description = action(method, p, t.items.get(itemId), this.cwd);
      if (!description || t.stopping)
        return this.server.send({ id, result: { decision: "decline" } });
      const requestId = crypto.randomUUID();
      if ([...t.requests.values()].some((pending) => pending.id === id))
        throw new AgentError("protocol_error");
      t.requests.set(requestId, { id, itemId });
      t.emit({ type: "approval_requested", requestId, action: description });
    } else if (terminal) {
      if (terminal.status === "interrupted")
        this.finish(t, { type: "cancelled" });
      else if (!t.stopping) {
        if (terminal.status === "completed")
          this.finish(t, { type: "completed" });
        else if (terminal.status === "failed")
          this.finish(t, { type: "failed", code: "turn_failed" });
        else throw new AgentError("protocol_error");
      }
    } else if (!t.stopping) {
      if (method === "item/agentMessage/delta" && typeof p.delta === "string")
        t.emit({ type: "text_delta", text: p.delta });
      if (method === "item/started" || method === "item/completed") {
        const item = object(p.item),
          tool = identifier(item.type),
          itemId = identifier(item.id);
        if (!tools.has(tool) || t.completedItems.has(itemId)) return;
        if (method === "item/started") {
          if (t.items.has(itemId)) return;
          t.items.set(itemId, item);
          t.emit({ type: "tool_started", itemId, tool });
        } else {
          for (const [key, pending] of t.requests)
            if (pending.itemId === itemId) t.requests.delete(key);
          t.completedItems.add(itemId);
          t.items.delete(itemId);
          if (
            (tool === "commandExecution" || tool === "fileChange") &&
            !item.status
          )
            throw new AgentError("protocol_error");
          const status =
            item.status === "interrupted"
              ? "failed"
              : (item.status ?? "completed");
          if (
            status !== "completed" &&
            status !== "failed" &&
            status !== "declined"
          )
            throw new AgentError("protocol_error");
          t.emit({ type: "tool_completed", itemId, tool, status });
        }
      }
    }
  }
  async respond(requestId: string, decision: "accept" | "decline") {
    const requests = this.active?.requests,
      id = requests?.get(requestId)?.id;
    if (!requests || id === undefined)
      throw new AgentError("approval_not_pending");
    if (decision !== "accept" && decision !== "decline")
      throw new AgentError("invalid_request");
    requests.delete(requestId);
    this.server.send({ id, result: { decision } });
  }
  async interrupt() {
    const t = this.active;
    if (!t) return;
    t.requests.clear();
    t.stopping ??= this.stop(t);
    return t.stopping;
  }
  private async stop(t: Turn) {
    if (!t.id) return this.dispose();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.server
          .rpc("turn/interrupt", { threadId: this.id, turnId: t.id }, 3000)
          .then(() => t.settled.promise),
        t.settled.promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3000);
        }),
      ]);
    } catch {
      /* Fall back to process termination. */
    } finally {
      clearTimeout(timer);
    }
    if (!t.done) await this.dispose();
  }
  dispose() {
    return this.close();
  }
  private close(code?: string) {
    this.closing ??= this.cleanup(code);
    return this.closing;
  }
  private async cleanup(code?: string) {
    this.active?.requests.clear();
    try {
      await this.server.close();
      this.release();
    } catch (e) {
      code = "cleanup_failed";
      throw e;
    } finally {
      if (this.active)
        this.finish(
          this.active,
          code ? { type: "failed", code } : { type: "cancelled" },
        );
    }
  }
}
