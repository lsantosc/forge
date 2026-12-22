import type { AgentEvent } from "@forge/contracts";
import { FakeAgentAdapter } from "./testing/fake.js";
import { expect, test, mock, spyOn } from "bun:test";
import { AgentRegistry } from "./registry.js";

function setup() {
  const registry = new AgentRegistry();
  const adapter = {
    id: "fake",
    capabilities: ["approval", "interrupt"] as const,
    open: mock(async () => {
      throw Error("unexpected open");
    }),
  };
  registry.register(adapter);
  return { registry, adapter };
}
test("C1 - exact instance", () => {
  const { registry, adapter } = setup();
  expect(registry.resolve("fake")).toBe(adapter);
  expect(registry.resolve("fake", ["interrupt", "approval"])).toBe(adapter);
});
test("C2 - case sensitive", () => {
  expect(() => setup().registry.resolve("Fake")).toThrow(
    expect.objectContaining({ code: "adapter_not_found" }),
  );
});
test("C3 - no fallback or open", () => {
  const { registry, adapter } = setup();
  let calls = 0;
  const open = async () => {
    calls++;
    throw Error();
  };
  registry.register({ ...adapter, id: "one", open });
  registry.register({
    ...adapter,
    id: "two",
    capabilities: ["interrupt", "resume"],
    resume: open,
    open,
  });
  expect(() => registry.resolve("one", ["interrupt", "resume"])).toThrow(
    expect.objectContaining({ code: "unsupported_capability" }),
  );
  expect(calls).toBe(0);
});
test("C4 - duplicate preserves original", () => {
  const { registry, adapter } = setup();
  expect(() => registry.register({ ...adapter })).toThrow(
    expect.objectContaining({ code: "duplicate_adapter" }),
  );
  expect(registry.resolve("fake")).toBe(adapter);
});
test("C21 - invalid input", () => {
  const { registry, adapter } = setup();
  for (const call of [
    () => registry.resolve(""),
    () => registry.resolve("fake", ["unknown"] as never),
    () => registry.register({ ...adapter, id: " " }),
  ])
    expect(call).toThrow(expect.objectContaining({ code: "invalid_request" }));
  expect(adapter.open).not.toHaveBeenCalled();
});

const success: AgentEvent[] = [
  { type: "text_delta", text: "ol" },
  { type: "text_delta", text: "á" },
  { type: "completed" },
];
const request: AgentEvent = {
  type: "approval_requested",
  requestId: "r1",
  action: "write",
};
const cancel: AgentEvent = { type: "cancelled" };
async function collect(stream: AsyncIterable<AgentEvent>) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}
async function fixture() {
  const adapter = new FakeAgentAdapter();
  const session = await adapter.open();
  return { adapter, session };
}
async function pending() {
  const { adapter, session } = await fixture();
  const stream = session.prompt("approval");
  expect(await stream.next()).toEqual({ done: false, value: request });
  return { session, stream, adapter };
}
function code(code: string) {
  return expect.objectContaining({ code });
}
test("C5 - ordered deltas and one terminal", async () => {
  expect(await collect((await fixture()).session.prompt("success"))).toEqual(
    success,
  );
});
test("C6 - partial failure", async () => {
  expect(await collect((await fixture()).session.prompt("failure"))).toEqual([
    success[0],
    { type: "failed", code: "fake_failure" },
  ]);
});
test("C8 - offline fake", async () => {
  const { session } = await fixture();
  expect(await collect(session.prompt("offline"))).toEqual(success);
  await session.dispose();
});
test("C9 - independent sessions", async () => {
  const { adapter, session } = await pending();
  const other = await adapter.open();
  expect(other.id).not.toBe(session.id);
  expect(await collect(other.prompt("test"))).toEqual(success);
  await session.dispose();
});
test("C10 - busy while streaming or waiting", async () => {
  const { session: concurrent } = await fixture();
  const first = concurrent.prompt("first");
  const start = first.next();
  await expect(concurrent.prompt("racing").next()).rejects.toThrow(
    code("session_busy"),
  );
  expect((await start).value).toEqual(success[0]);
  expect(await collect(first)).toEqual(success.slice(1));
  for (const text of ["success", "approval"]) {
    const { session } = await fixture();
    const stream = session.prompt(text);
    await stream.next();
    await expect(collect(session.prompt("second"))).rejects.toThrow(
      code("session_busy"),
    );
    if (text === "approval") await session.respond("r1", "accept");
    expect(await collect(stream)).toEqual(
      text === "approval" ? success : success.slice(1),
    );
  }
});
test("C11 - await decision", async () => {
  const { session, stream } = await pending();
  let advanced = false;
  const next = stream.next().then((event) => {
    advanced = true;
    return event;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(advanced).toBeFalse();
  expect(session.actions).toEqual([]);
  await session.respond("r1", "accept");
  expect((await next).value).toEqual(success[0]);
});
test("C12 - accept once", async () => {
  const { session, stream } = await pending();
  await session.respond("r1", "accept");
  expect(await collect(stream)).toEqual(success);
  expect(session.actions).toEqual(["write"]);
});
test("C13 - decline and continue", async () => {
  const { session, stream } = await pending();
  await session.respond("r1", "decline");
  expect(await collect(stream)).toEqual(success);
  expect(session.actions).toEqual([]);
});
test("C14 - wrong or repeated request", async () => {
  const { session } = await pending();
  await expect(session.respond("wrong", "accept")).rejects.toThrow(
    code("approval_not_pending"),
  );
  expect(session.actions).toEqual([]);
  await session.respond("r1", "accept");
  await expect(session.respond("r1", "accept")).rejects.toThrow(
    code("approval_not_pending"),
  );
  expect(session.actions).toEqual(["write"]);
});
test("C15 - interrupt at delta and blocked approval", async () => {
  for (const text of ["success", "approval"]) {
    const { session } = await fixture();
    await session.interrupt();
    const stream = session.prompt(text);
    await stream.next();
    const blocked = text === "approval" ? collect(stream) : undefined;
    await session.interrupt();
    await session.interrupt();
    expect(await (blocked ?? collect(stream))).toEqual([cancel]);
    expect(await collect(session.prompt("next"))).toEqual(success);
  }
});
test("C16 - dispose twice", async () => {
  const { session, stream } = await pending();
  await session.dispose();
  await session.dispose();
  expect(await collect(stream)).toEqual([cancel]);
  await expect(collect(session.prompt("again"))).rejects.toThrow(
    code("session_closed"),
  );
});
test("C17 - resume completed history only", async () => {
  const { adapter, session } = await fixture();
  await collect(session.prompt("A"));
  const b = session.prompt("approval");
  await b.next();
  await session.dispose();
  const resumed = await adapter.resume(session.id);
  expect(resumed).not.toBe(session);
  expect(resumed.id).toBe(session.id);
  expect(resumed.history).toEqual(["A"]);
  await expect(resumed.respond("r1", "accept")).rejects.toThrow(
    code("approval_not_pending"),
  );
  expect(await collect(resumed.prompt("C"))).toEqual(success);
  expect(resumed.history).toEqual(["A", "C"]);
});
test("C18 - unknown across instances", async () => {
  const { session } = await fixture();
  await session.dispose();
  const other = new FakeAgentAdapter();
  await other.open();
  await expect(other.resume(session.id)).rejects.toThrow(
    code("session_not_found"),
  );
});
test("C19 - already open", async () => {
  const { adapter, session } = await fixture();
  await expect(adapter.resume(session.id)).rejects.toThrow(
    code("session_busy"),
  );
});
test("C20 - minimal provider", async () => {
  const registry = new AgentRegistry();
  registry.register({
    id: "minimal",
    capabilities: [],
    async open() {
      const { session } = await fixture();
      return {
        id: session.id,
        prompt: session.prompt.bind(session),
        dispose: session.dispose.bind(session),
      };
    },
  });
  for (const capability of ["approval", "interrupt", "resume"] as const)
    expect(() => registry.resolve("minimal", [capability])).toThrow(
      code("unsupported_capability"),
    );
  const minimal = await registry.resolve("minimal").open();
  expect(await collect(minimal.prompt("test"))).toEqual(success);
  await minimal.dispose();
  registry.register(new FakeAgentAdapter());
  expect(registry.resolve("fake", ["approval", "interrupt", "resume"]).id).toBe(
    "fake",
  );
});
test("C24 - no prompt in diagnostics", async () => {
  const { session } = await fixture();
  const logs = (["log", "warn", "info", "error", "debug"] as const).map(
    (method) => spyOn(console, method).mockImplementation(() => {}),
  );
  try {
    const events = await collect(session.prompt("failure:PRIVATE_MARKER"));
    for (const log of logs) expect(log.mock.calls).toEqual([]);
    expect(events.at(-1)).toEqual({ type: "failed", code: "fake_failure" });
    expect(JSON.stringify(events)).not.toContain("PRIVATE_MARKER");
  } finally {
    for (const log of logs) log.mockRestore();
  }
});

test("a stale decision cannot authorize a new action after resume", async () => {
  const { adapter, session } = await pending();
  await session.dispose();
  const resumed = await adapter.resume(session.id);
  const stream = resumed.prompt("approval");
  await stream.next();
  await expect(resumed.respond("r1", "accept")).rejects.toThrow(
    code("approval_not_pending"),
  );
  expect(resumed.actions).toEqual([]);
  await resumed.dispose();
});
