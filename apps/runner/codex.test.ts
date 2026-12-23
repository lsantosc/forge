import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { CodexAdapter, registerCodex } from "./codex.js";
import { AgentRegistry } from "./registry.js";
import type { AgentSession } from "@forge/contracts";

const dirs: string[] = [];
const sessions: AgentSession[] = [];
function directory() {
  const dir = realpathSync(mkdtempSync(tmpdir() + "/forge-"));
  dirs.push(dir);
  return dir;
}
function fixture() {
  const cwd = directory(),
    home = directory();
  const adapter = new CodexAdapter(
    { cwd, home },
    [process.execPath, import.meta.dir + "/testing/server.ts"],
    1000,
  );
  const read = (name: string) => readFileSync(cwd + "/" + name, "utf8");
  return {
    adapter,
    cwd,
    home,
    read,
    async open() {
      const s = await adapter.open();
      sessions.push(s);
      return s;
    },
  };
}
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.dispose();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function collect(s: AgentSession, text: string) {
  const result = [];
  for await (const e of s.prompt(text)) result.push(e);
  return result;
}
async function approval(
  s: Awaited<ReturnType<CodexAdapter["open"]>>,
  text = "command",
) {
  const stream = s.prompt(text);
  const start = (await stream.next()).value;
  const request = (await stream.next()).value;
  if (request?.type !== "approval_requested") throw Error("missing request");
  return { stream, start, request };
}
test("C1 - isolated threads and ordered deltas", async () => {
  const a = fixture(),
    b = fixture();
  const x = await a.open(),
    y = await b.open();
  expect(x.id).not.toBe(y.id);
  expect(x.id).toBe(a.read("native"));
  expect(a.read("methods").trim().split("\n")).toEqual([
    "initialize",
    "initialized",
    "account/read",
    "thread/start",
  ]);
  expect(JSON.parse(a.read("info"))).toMatchObject({
    home: a.home,
    profile: a.home,
  });
  expect(JSON.parse(a.read("info")).pid).not.toBe(
    JSON.parse(b.read("info")).pid,
  );
  expect(await collect(x, "text")).toEqual([
    { type: "text_delta", text: "a" },
    { type: "text_delta", text: "b" },
    { type: "completed" },
  ]);
});
test("C2 - empty account closes process", async () => {
  const f = fixture();
  expect(() => new CodexAdapter({ cwd: f.cwd, home: f.cwd })).toThrow(
    "auth_required",
  );
  writeFileSync(f.cwd + "/empty", "");
  await expect(f.open()).rejects.toThrow("auth_required");
  expect(existsSync(f.cwd + "/thread")).toBeFalse();
  expect(() => process.kill(JSON.parse(f.read("info")).pid, 0)).toThrow();
});
test("C4 - tool identity only", async () => {
  const s = await fixture().open();
  const events = await collect(s, "tools");
  expect(events.filter((e) => e.type === "tool_started")).toEqual([
    { type: "tool_started", itemId: "1", tool: "commandExecution" },
    { type: "tool_started", itemId: "2", tool: "commandExecution" },
    { type: "tool_started", itemId: "3", tool: "fileChange" },
  ]);
  expect((await approval(s)).start).toEqual({
    type: "tool_started",
    itemId: "1",
    tool: "commandExecution",
  });
});
test("C5 - file terminal omits raw payload", async () => {
  const s = await fixture().open(),
    { request, stream } = await approval(s, "file");
  const events = await collect(await fixture().open(), "tools");
  expect(events.filter((e) => e.type === "tool_completed")).toEqual([
    {
      type: "tool_completed",
      itemId: "1",
      tool: "commandExecution",
      status: "declined",
    },
    {
      type: "tool_completed",
      itemId: "2",
      tool: "commandExecution",
      status: "completed",
    },
    {
      type: "tool_completed",
      itemId: "3",
      tool: "fileChange",
      status: "failed",
    },
  ]);
  await s.respond(request.requestId, "decline");
  expect((await stream.next()).value).toEqual({
    type: "tool_completed",
    itemId: "1",
    tool: "fileChange",
    status: "declined",
  });
});
test("C6 - concurrency", async () => {
  const s = await fixture().open();
  await approval(s);
  await expect(collect(s, "text")).rejects.toThrow("session_busy");
  expect((await collect(await fixture().open(), "text")).at(-1)).toEqual({
    type: "completed",
  });
});
test("C7 - error taxonomy", async () => {
  const f = fixture();
  await expect(
    new CodexAdapter(f, ["/nonexistent-codex"]).open(),
  ).rejects.toThrow("provider_unavailable");
  for (const [mode, code] of Object.entries({
    eof: "process_exited",
    bad: "protocol_error",
    unsupported: "unsupported_capability",
    rpc: "rpc_error",
    timeout: "timeout",
    fail: "turn_failed",
  })) {
    const s = await fixture().open();
    expect(await collect(s, mode)).toEqual([{ type: "failed", code }]);
    await s.dispose();
  }
});
test("C8 - diagnostics exclude sentinel", async () => {
  if (!process.env.FORGE_SENTINEL_CHILD) {
    const run = Bun.spawn(
      [process.execPath, "test", import.meta.path, "-t", "C8 - diagnostics"],
      {
        env: { ...process.env, FORGE_SENTINEL_CHILD: "1" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err, exit] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);
    expect(exit).toBe(0);
    expect(out + err).toContain("(pass) C8 - diagnostics");
    expect(out + err).not.toContain("SECRET_SENTINEL");
    return;
  }
  const previous = process.env.SENTINEL;
  process.env.SENTINEL = "SECRET_SENTINEL";
  try {
    const f = fixture();
    expect(
      JSON.stringify(await collect(await f.open(), "rpc")) + f.read("info"),
    ).not.toContain("SECRET_SENTINEL");
  } finally {
    if (previous === undefined) delete process.env.SENTINEL;
    else process.env.SENTINEL = previous;
  }
});
test("C9 - restrictive policy on open and resume", async () => {
  const f = fixture(),
    s = await f.open();
  const bad = fixture();
  writeFileSync(bad.cwd + "/permissive", "");
  await expect(bad.open()).rejects.toThrow("protocol_error");
  const policy = {
    cwd: f.cwd,
    sandbox: "read-only",
    approvalPolicy: "on-request",
  };
  expect(JSON.parse(f.read("thread"))).toMatchObject(policy);
  await s.dispose();
  const next = await f.adapter.resume(s.id);
  sessions.push(next);
  expect(JSON.parse(f.read("thread"))).toMatchObject({
    ...policy,
    threadId: s.id,
  });
});
test("C10 - independent pending approvals", async () => {
  const f = fixture(),
    s = await f.open(),
    { stream, request } = await approval(s, "pair");
  expect(request.action).toContain("printf ok");
  await stream.next();
  const other = (await stream.next()).value;
  if (other?.type !== "approval_requested") throw Error();
  expect(other.requestId).not.toBe(request.requestId);
  expect(existsSync(f.cwd + "/decisions")).toBeFalse();
  await s.respond(other.requestId, "decline");
  await s.respond(request.requestId, "accept");
  for await (const _ of stream) {
  }
  expect(
    f
      .read("decisions")
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x).id),
  ).toEqual([2, 1]);
});
test("C11 - one accept", async () => {
  const f = fixture(),
    s = await f.open(),
    { request, stream } = await approval(s);
  await s.respond(request.requestId, "accept");
  expect((await stream.next()).value).toMatchObject({ status: "completed" });
  expect(f.read("permitido.txt")).toBe("ok");
  expect(JSON.parse(f.read("decisions"))).toEqual({
    id: 1,
    result: { decision: "accept" },
  });
  expect((await stream.next()).value).toEqual({ type: "completed" });
  expect((await approval(s)).request.requestId).not.toBe(request.requestId);
});
test("C12 - declined file", async () => {
  const f = fixture(),
    s = await f.open(),
    { request, stream } = await approval(s, "file");
  expect(request.action).toContain("negado.txt");
  await s.respond(request.requestId, "decline");
  for await (const _ of stream) {
  }
  expect(JSON.parse(f.read("decisions")).result.decision).toBe("decline");
  expect(existsSync(f.cwd + "/negado.txt")).toBeFalse();
  const command = await approval(s);
  await s.respond(command.request.requestId, "decline");
  for await (const _ of command.stream) {
  }
  expect(existsSync(f.cwd + "/permitido.txt")).toBeFalse();
  const patch = await approval(s, "file");
  await s.respond(patch.request.requestId, "accept");
  for await (const _ of patch.stream) {
  }
  expect(f.read("negado.txt")).toBe("ok");
});
test("C13 - stale or foreign approval", async () => {
  const expired = await fixture().open(),
    old = await approval(expired, "expired");
  await old.stream.next();
  await expect(
    expired.respond(old.request.requestId, "accept"),
  ).rejects.toThrow("approval_not_pending");
  const s = await fixture().open(),
    other = await fixture().open();
  const { request } = await approval(s);
  await approval(other);
  await expect(other.respond(request.requestId, "accept")).rejects.toThrow(
    "approval_not_pending",
  );
  await s.respond(request.requestId, "decline");
  await expect(s.respond(request.requestId, "accept")).rejects.toThrow(
    "approval_not_pending",
  );
});
test("C14 - fail closed", async () => {
  const f = fixture(),
    s = await f.open();
  await collect(s, "unknown");
  expect(JSON.parse(f.read("decisions")).error.code).toBe(-32601);
  expect((await collect(s, "unsafe"))[1]).toMatchObject({ status: "declined" });
  const mismatch = await collect(s, "mismatch");
  expect(mismatch.some((e) => e.type === "approval_requested")).toBeFalse();
  expect(mismatch[1]).toMatchObject({ status: "declined" });
  expect(existsSync(f.cwd + "/permitido.txt")).toBeFalse();
  const { request } = await approval(s);
  await expect(
    // @ts-expect-error runtime boundary
    s.respond(request.requestId, "acceptForSession"),
  ).rejects.toThrow("invalid_request");
});
test("C15 - interrupt pending request once", async () => {
  const s = await fixture().open(),
    { stream, request } = await approval(s);
  await s.interrupt();
  await s.interrupt();
  expect((await stream.next()).value).toEqual({ type: "cancelled" });
  expect((await stream.next()).done).toBeTrue();
  await expect(s.respond(request.requestId, "accept")).rejects.toThrow(
    "approval_not_pending",
  );
});
test("C16 - kill resistant descendants only", async () => {
  const f = fixture(),
    s = await f.open(),
    other = await fixture().open();
  const stream = s.prompt("hang");
  await stream.next();
  const pid = Number(f.read("child"));
  process.kill(pid, 0);
  const detached =
    process.platform === "linux" ? Number(f.read("detached")) : undefined;
  if (detached) process.kill(detached, 0);
  await s.interrupt();
  if (detached) expect(() => process.kill(detached, 0)).toThrow();
  expect(() => process.kill(pid, 0)).toThrow();
  expect((await stream.next()).value).toEqual({ type: "cancelled" });
  expect((await collect(other, "text")).at(-1)).toEqual({ type: "completed" });
}, 12000);
test("C17 - idempotent dispose", async () => {
  const s = await fixture().open(),
    { stream } = await approval(s);
  await Promise.all([s.dispose(), s.dispose()]);
  expect((await stream.next()).value).toEqual({ type: "cancelled" });
  await expect(collect(s, "text")).rejects.toThrow("session_closed");
});
test("C18 - resume only closed local threads", async () => {
  const f = fixture(),
    s = await f.open(),
    pid = JSON.parse(f.read("info")).pid;
  await expect(f.adapter.resume(s.id)).rejects.toThrow("session_busy");
  await s.dispose();
  await expect(fixture().adapter.resume(s.id)).rejects.toThrow(
    "session_not_found",
  );
  const next = await f.adapter.resume(s.id);
  sessions.push(next);
  expect(next.id).toBe(s.id);
  expect(JSON.parse(f.read("info")).pid).not.toBe(pid);
});
test("C19 - unproven capabilities unavailable", () => {
  const registry = new AgentRegistry();
  registerCodex(registry, { cwd: directory(), home: directory() });
  expect(registry.resolve("codex").capabilities).toEqual(
    process.platform === "linux" && process.arch === "arm64"
      ? ["approval", "interrupt", "resume"]
      : [],
  );
  for (const c of ["resume", "approval", "interrupt"] as const) {
    if (!registry.resolve("codex").capabilities.includes(c))
      expect(() => registry.resolve("codex", [c])).toThrow(
        "unsupported_capability",
      );
  }
});
