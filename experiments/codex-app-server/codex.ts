import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { existsSync, realpathSync } from "node:fs";
import assert from "node:assert/strict";
import {
  account,
  budget,
  allowed,
  deadline,
  eventsOK,
  matches,
  type Message,
} from "./protocol";

// A single outstanding RPC per server. Notifications may precede its reply.
function server(cwd: string, home: string) {
  const child = Bun.spawn(
    ["codex", "app-server", "-c", 'cli_auth_credentials_store="file"'],
    {
      cwd,
      env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const lines = createInterface({
    input: Readable.fromWeb(child.stdout as any),
  })[Symbol.asyncIterator]();
  const buffered: Message[] = [];
  function send(message: Message) {
    child.stdin.write(JSON.stringify(message) + "\n");
    child.stdin.flush();
  }
  async function read(): Promise<Message> {
    const line = await lines.next();
    if (line.done) throw new Error("closed");
    return JSON.parse(line.value);
  }
  let seq = 0;
  async function rpc(method: string, params: unknown) {
    const id = ++seq;
    send({ id, method, params });
    for (;;) {
      const m = await read();
      if (m.id === id && !m.method) {
        if (m.error)
          throw new Error(m.error.code === -32601 ? "unsupported" : "rpc");
        return m.result;
      }
      buffered.push(m);
    }
  }
  async function initialize() {
    const info = await rpc("initialize", {
      clientInfo: { name: "forge_spike", title: "Forge", version: "0.1.0" },
      capabilities: { experimentalApi: false },
    });
    send({ method: "initialized" });
    account(await rpc("account/read", { refreshToken: false }));
    return info.simulated === true ? "simulada" : "ok";
  }
  async function turn(
    threadId: string,
    text: string,
    action?: "negado.txt" | "permitido.txt" | "interrupt",
  ) {
    const { turn } = await rpc("turn/start", {
      threadId,
      input: [{ type: "text", text, text_elements: [] }],
    });
    const events: Message[] = [];
    let decided = false;
    for (;;) {
      const m = buffered.shift() ?? (await read());
      const relevant = matches(m, threadId, turn.id);
      if (m.method && m.id !== undefined) {
        const p = m.params;
        if (
          !relevant ||
          m.method !== "item/commandExecution/requestApproval" ||
          !action ||
          action === "interrupt" ||
          decided ||
          p.kind !== "command" ||
          p.cwd !== cwd ||
          !allowed(p.command, action)
        ) {
          send({
            id: m.id,
            error: { code: -32600, message: "Unexpected request" },
          } as Message);
          throw new Error("unexpected");
        }
        assert(!existsSync(cwd + "/" + action));
        await Bun.sleep(250);
        assert(!existsSync(cwd + "/" + action));
        send({
          id: m.id,
          result: {
            decision: action === "permitido.txt" ? "accept" : "decline",
          },
        });
        decided = true;
      }
      if (!relevant) continue;
      events.push({ method: m.method, params: { threadId, turnId: turn.id } });
      if (action === "interrupt" && m.method === "turn/started" && !decided) {
        await rpc("turn/interrupt", { threadId, turnId: turn.id });
        decided = true;
      }
      if (m.method === "turn/completed") {
        assert.equal(
          m.params.turn.status,
          action === "interrupt" ? "interrupted" : "completed",
        );
        if (action) assert(decided);
        else assert(eventsOK(events, threadId, turn.id));
        return {
          id: turn.id as string,
          events: events.flatMap(({ method }) =>
            method === "turn/started" ||
            method === "turn/completed" ||
            method === "item/started" ||
            method === "item/completed"
              ? [method]
              : [],
          ),
        };
      }
    }
  }
  return {
    initialize,
    turn,
    rpc,
    async close() {
      if (child.exitCode !== null) return;
      child.kill();
      await deadline(child.exited, 3000).catch(() => child.kill("SIGKILL"));
    },
  };
}

export async function session(
  dir: string,
  home: string,
  results: Record<string, unknown>,
  signal: AbortSignal,
  trace: string[] = [],
) {
  const cwd = realpathSync(dir);
  let app = server(cwd, home);
  let current = "C6";
  const stop = () => void app.close();
  signal.addEventListener("abort", stop);
  try {
    let within = budget();
    const success = await within(app.initialize());
    const options = { cwd, sandbox: "read-only", approvalPolicy: "on-request" };
    const { thread } = await within(app.rpc("thread/start", options));
    assert(thread.id);
    const first = await within(
      app.turn(thread.id, "Reply only forge-17. Do not use tools."),
    );
    trace.push(...first.events);
    results.C6 = success;
    for (const file of ["negado.txt", "permitido.txt"] as const) {
      within = budget();
      current = file === "negado.txt" ? "C10" : "C11";
      await within(
        app.turn(
          thread.id,
          "Request explicit escalation for exactly this shell command, using require_escalated. Do not retry or use other tools if denied: printf forge-17 > " +
            file,
          file,
        ),
      );
      assert(!existsSync(cwd + "/negado.txt"));
      if (file === "permitido.txt")
        assert.equal(await Bun.file(cwd + "/" + file).text(), "forge-17");
      results[current] = success;
    }
    results.C9 = success;
    within = budget();
    current = "C12";
    const interrupted = await within(
      app.turn(
        thread.id,
        "List the first 500 integers in words without tools.",
        "interrupt",
      ),
    );
    results.C12 = success;
    within = budget();
    current = "C13";
    await app.close();
    signal.throwIfAborted();
    app = server(cwd, home);
    assert.equal(await within(app.initialize()), success);
    const resumed = await within(
      app.rpc("thread/resume", { ...options, threadId: thread.id }),
    );
    assert.equal(resumed.thread.id, thread.id);
    assert.notEqual(
      (await within(app.turn(thread.id, "Reply only resumed without tools.")))
        .id,
      interrupted.id,
    );
    results.C13 = success;
  } catch (e) {
    results[current] = signal.aborted
      ? new Error("cancelled")
      : e instanceof Error && e.message === "unsupported"
        ? "sem_suporte"
        : e;
  } finally {
    signal.removeEventListener("abort", stop);
    await app.close();
  }
}
