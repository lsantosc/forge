import type { AgentAdapter, AgentEvent, AgentSession } from "@forge/contracts";
import { AgentError } from "../registry.js";

export class FakeAgentAdapter implements AgentAdapter {
  readonly id = "fake";
  readonly capabilities = ["approval", "interrupt", "resume"] as const;
  private readonly sessions = new Map<string, FakeSession>();

  async open() {
    return this.attach(crypto.randomUUID(), []);
  }

  async resume(id: string) {
    const previous = this.sessions.get(id);
    if (!previous) throw new AgentError("session_not_found");
    if (!previous.closed) throw new AgentError("session_busy");
    return this.attach(id, [...previous.history], previous.requests);
  }

  private attach(id: string, history: string[], requests = 0) {
    const session = new FakeSession(id, history, requests);
    this.sessions.set(id, session);
    return session;
  }
}

type Turn = { pending?: { id: string; release: () => void } };

class FakeSession implements AgentSession {
  readonly actions: string[] = [];
  closed = false;
  private active?: Turn;

  constructor(
    readonly id: string,
    readonly history: string[],
    private requestNumber = 0,
  ) {}

  get requests() {
    return this.requestNumber;
  }
  async *prompt(text: string): AsyncGenerator<AgentEvent, void> {
    if (this.closed) throw new AgentError("session_closed");
    if (this.active) throw new AgentError("session_busy");
    const turn: Turn = {};
    this.active = turn;
    let terminal: AgentEvent = { type: "cancelled" };
    try {
      if (text === "approval") {
        const requestId = `r${++this.requestNumber}`;
        const decision = new Promise<void>((release) => {
          turn.pending = { id: requestId, release };
        });
        yield { type: "approval_requested", requestId, action: "write" };
        await decision;
      }
      if (this.active === turn) yield { type: "text_delta", text: "ol" };
      if (this.active === turn) {
        if (text === "failure" || text.startsWith("failure:")) {
          terminal = { type: "failed", code: "fake_failure" };
        } else {
          yield { type: "text_delta", text: "á" };
          if (this.active === turn) {
            this.history.push(text);
            terminal = { type: "completed" };
          }
        }
      }
    } finally {
      if (this.active === turn) this.active = undefined;
    }
    yield terminal;
  }

  async respond(requestId: string, decision: "accept" | "decline") {
    const turn = this.active;
    if (!turn?.pending || turn.pending.id !== requestId)
      throw new AgentError("approval_not_pending");
    if (decision !== "accept" && decision !== "decline")
      throw new AgentError("invalid_request");
    const { release } = turn.pending;
    turn.pending = undefined;
    if (decision === "accept") this.actions.push("write");
    release();
  }

  async interrupt() {
    this.active?.pending?.release();
    this.active = undefined;
  }

  async dispose() {
    this.closed = true;
    await this.interrupt();
  }
}
