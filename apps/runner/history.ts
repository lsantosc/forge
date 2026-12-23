import { CodexAdapter } from "./codex.js";
import type { AgentEvent, AgentSession, HistoryEvent, SessionContext } from "@forge/contracts";
import { appendEvents, createSession, sessionState, type HistoryDB } from "@forge/db/history";
import { AgentError, type AgentRegistry } from "./registry.js";

type Options = Omit<SessionContext, "capabilities"> & { organizationId: string; stepId: string };
const allowedCodes = new Set([
  "protocol_error",
  "turn_failed",
  "auth_required",
  "cancelled",
  "stream_error",
  "timeout",
  "agent_error",
]);
function redactor(secrets: readonly string[]) {
  const known = secrets.filter(Boolean).sort((a, b) => b.length - a.length);
  return (value: string) => {
    let text = value;
    for (const secret of known) text = text.replaceAll(secret, "[REDACTED]");
    return text
      .replace(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
        "[REDACTED]",
      )
      .replace(/(\w+:\/\/)[^/\s@]+@/g, "$1[REDACTED]@")
      .replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [REDACTED]")
      .replace(
        /((?:password|token|secret|api[_-]?key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s,;&}]+)/gi,
        "$1[REDACTED]",
      )
      .replace(/(^|[\s"'=(])(?:~?\/(?!\/)|[A-Za-z]:[\\/]|\\\\)[^\s"'<>]*/g, "$1[REDACTED]")
      .replace(/(?:github_pat_|gh[pousr]_|sk-|xox[baprs]-|glpat-)[\w-]+/g, "[REDACTED]");
  };
}
function validateIdentity(value: string, clean: (v: string) => string) {
  if (
    !value.trim() ||
    value !== clean(value) ||
    value.includes("\0") ||
    /^(?:[A-Za-z]:[\\/]|\/|~\/)/.test(value)
  )
    throw new AgentError("invalid_request");
}
function normalize(event: AgentEvent, text: string, clean: (v: string) => string): HistoryEvent {
  const { type } = event;
  const message = text ? { message: { role: "assistant" as const, text: clean(text) } } : null;
  switch (type) {
    case "completed":
    case "cancelled":
      return { type, data: message };
    case "failed":
      return {
        type,
        data: { ...message, code: allowedCodes.has(event.code) ? event.code : "agent_error" },
      };
    case "text_delta":
      return { type, data: null };
    case "approval_requested":
      validateIdentity(event.requestId, clean);
      return { type, data: { requestId: event.requestId, action: clean(event.action) } };
    case "tool_started":
    case "tool_completed": {
      validateIdentity(event.itemId, clean);
      validateIdentity(event.tool, clean);
      const data = { itemId: event.itemId, tool: event.tool };
      return type === "tool_started"
        ? { type, data }
        : { type, data: { ...data, status: event.status } };
    }
    default:
      return { type: "unknown", data: null };
  }
}
async function storage<T>(call: () => Promise<T>) {
  try {
    return await call();
  } catch (error) {
    if (
      error instanceof Error &&
      ["session_not_found", "sequence_conflict", "invalid_sequence"].includes(error.message)
    )
      throw new AgentError(error.message);
    throw new AgentError("history_unavailable");
  }
}
async function* stream(session: AgentSession, prompt: string): AsyncGenerator<AgentEvent> {
  try {
    for await (const event of session.prompt(prompt)) {
      yield event;
      if (["completed", "failed", "cancelled"].includes(event.type)) return;
    }
  } catch {
    /* Never persist provider diagnostics. */
  }
  yield { type: "failed", code: "stream_error" };
}
function recording(
  db: HistoryDB,
  organizationId: string,
  id: string,
  session: AgentSession,
  next: bigint,
  clean: (v: string) => string,
) {
  let busy = false,
    closed = false;
  async function save(entry: HistoryEvent) {
    await storage(() => appendEvents(db, { organizationId, sessionId: id }, next, [entry]));
    next++;
  }
  return {
    id,
    nativeId: session.id,
    interrupt: session.interrupt?.bind(session),
    respond: session.respond?.bind(session),
    async dispose() {
      closed = true;
      await session.dispose();
    },
    async *prompt(text: string) {
      if (closed) throw new AgentError("session_closed");
      if (busy) throw new AgentError("session_busy");
      busy = true;
      let terminal = false;
      try {
        await save({ type: "prompt", data: { message: { role: "user", text: clean(text) } } });
        let output = "";
        for await (const event of stream(session, text)) {
          if (event.type === "text_delta") output += event.text;
          const end = ["completed", "failed", "cancelled"].includes(event.type);
          await save(normalize(event, end ? output : "", clean));
          terminal = end;
          yield event;
        }
      } finally {
        busy = false;
        if (!terminal) closed = true;
      }
    },
  };
}
export function openRecorded(
  db: HistoryDB,
  registry: AgentRegistry,
  options: Options,
  secrets: readonly string[],
) {
  return connect(db, registry, options, secrets);
}
export function resumeRecorded(
  db: HistoryDB,
  registry: AgentRegistry,
  options: Options,
  id: string,
  secrets: readonly string[],
  position: bigint,
) {
  if (typeof position !== "bigint") throw new AgentError("invalid_sequence");
  return connect(db, registry, options, secrets, { id, position });
}
async function connect(
  db: HistoryDB,
  registry: AgentRegistry,
  { organizationId, stepId, ...metadata }: Options,
  secrets: readonly string[],
  attempt?: { id: string; position: bigint },
) {
  const id = attempt?.id;
  const previous =
    id !== undefined
      ? await storage(() => sessionState(db, { organizationId, sessionId: id }, attempt?.position))
      : undefined;
  if (
    previous &&
    (previous.stepId !== stepId ||
      previous.context.adapterId !== metadata.adapterId ||
      previous.context.workspaceRef !== metadata.workspaceRef)
  )
    throw new AgentError("session_not_found");
  const adapter = registry.resolve(metadata.adapterId, previous ? ["resume"] : []);
  if (previous && !adapter.resume) throw new AgentError("unsupported_capability");
  const session =
    previous && adapter instanceof CodexAdapter
      ? await adapter.resumeStored(previous)
      : previous && adapter.resume
        ? await adapter.resume(previous.nativeId)
        : await adapter.open();
  try {
    if (previous && session.id !== previous.nativeId) throw new AgentError("session_not_found");
    validateIdentity(session.id, redactor(secrets));
    const clean = redactor([...secrets, session.id]);
    for (const value of Object.values(metadata)) validateIdentity(value, clean);
    const context = { ...metadata, capabilities: [...adapter.capabilities] };
    if (previous && id !== undefined) {
      const batch: HistoryEvent[] = [];
      if (previous.interrupted)
        batch.push({ type: "failed", data: { code: "runner_interrupted" } });
      batch.push({ type: "resumed", data: { context } });
      const scope = { organizationId, sessionId: id };
      await storage(() => appendEvents(db, scope, previous.next, batch));
      return recording(
        db,
        organizationId,
        id,
        session,
        previous.next + BigInt(batch.length),
        clean,
      );
    }
    const created = await storage(() =>
      createSession(db, organizationId, stepId, session.id, context),
    );
    return recording(db, organizationId, created, session, 0n, clean);
  } catch (error) {
    await session.dispose().catch(() => {});
    throw error;
  }
}
