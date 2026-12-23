import { createInterface } from "node:readline";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

let threadId = crypto.randomUUID();
let turnId = "";
let mode = "";
const send = (value: unknown) => console.log(JSON.stringify(value));
const notify = (method: string, data: object) =>
  send({ method, params: { threadId, turnId, ...data } });
const finish = (status = "completed") =>
  notify("turn/completed", { turn: { id: turnId, status } });
const delta = (delta: string) => notify("item/agentMessage/delta", { delta });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params: p, result, error } = JSON.parse(line);
  if (method) appendFileSync("methods", method + "\n");
  const reply = (result: unknown) => send({ id, result });
  if (method === "initialize") {
    writeFileSync(
      "info",
      JSON.stringify({
        pid: process.pid,
        home: process.env.HOME,
        profile: process.env.CODEX_HOME,
        secret: process.env.SENTINEL,
      }),
    );
    reply({});
  } else if (method === "account/read")
    reply({ account: existsSync("empty") ? null : { type: "chatgpt" } });
  else if (method === "thread/start" || method === "thread/resume") {
    threadId = p.threadId ?? threadId;
    writeFileSync("native", p.threadId ?? threadId);
    writeFileSync("thread", JSON.stringify(p));
    reply({
      thread: { id: threadId, cwd: process.cwd() },
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: {
        type: existsSync("permissive") ? "dangerFullAccess" : "readOnly",
      },
    });
  } else if (method === "turn/start") {
    turnId = crypto.randomUUID();
    mode = p.input[0].text;
    if (mode === "eof") process.exit(1);
    if (mode === "bad") {
      console.log("{");
      continue;
    }
    if (mode === "timeout") continue;
    if (mode === "unsupported" || mode === "rpc") {
      console.error("SECRET_SENTINEL");
      send({
        id,
        error: {
          code: mode === "rpc" ? -1 : -32601,
          message: "SECRET_SENTINEL",
        },
      });
      continue;
    }
    if (mode === "text") {
      delta("a");
      notify("item/agentMessage/delta", { threadId: "other", delta: "bad" });
      notify("item/agentMessage/delta", { turnId: "old", delta: "bad" });
    }
    reply({ turn: { id: turnId } });
    if (mode === "text") {
      delta("b");
      finish();
      finish();
      continue;
    }
    if (mode === "fail") {
      finish("failed");
      continue;
    }
    if (mode === "hang") {
      process.on("SIGTERM", () => {});
      spawn("/bin/sh", ["-c", "trap '' TERM; echo $$ > child; exec sleep 60"], {
        stdio: "ignore",
      });
      if (process.platform === "linux") {
        spawn(
          "/bin/sh",
          ["-c", "trap '' TERM; echo $$ > detached; exec sleep 60"],
          { stdio: "ignore", detached: true },
        );
        while (!existsSync("detached")) await Bun.sleep(5);
      }
      while (!existsSync("child")) await Bun.sleep(5);
      delta("ready");
      continue;
    }
    if (mode === "unknown") {
      send({ id: 42, method: "unknown", params: { threadId, turnId } });
      continue;
    }
    if (mode === "tools") {
      for (const [id, type, status] of [
        ["0", "agentMessage", "completed"],
        ["1", "commandExecution", "declined"],
        ["2", "commandExecution", "completed"],
        ["3", "fileChange", "failed"],
      ]) {
        const item = { id, type, status };
        notify("item/started", { item });
        notify("item/started", { item });
        notify("item/completed", { item });
        notify("item/completed", { item });
      }
      finish();
      continue;
    }
    for (const n of mode === "pair" ? [1, 2] : [1]) {
      const type = mode === "file" ? "fileChange" : "commandExecution";
      const itemId = String(n);
      const command =
        mode === "unsafe" ? "echo\ntrick" : "printf ok > permitido.txt";
      notify("item/started", {
        item: {
          id: itemId,
          type,
          command,
          changes: [{ path: "negado.txt", diff: "SECRET_SENTINEL" }],
        },
      });
      send({
        id: n,
        method: "item/" + type + "/requestApproval",
        params: {
          threadId,
          turnId,
          itemId,
          command: mode === "mismatch" ? "echo hello" : command,
          cwd: process.cwd(),
        },
      });
      if (mode === "expired") {
        notify("serverRequest/resolved", { requestId: n });
        delta("expired");
      }
    }
  } else if (method === "turn/interrupt") {
    if (mode !== "hang") {
      reply({});
      finish("interrupted");
      delta("late");
    }
  } else if (!method) {
    appendFileSync("decisions", JSON.stringify({ id, result, error }) + "\n");
    if (error) {
      finish("failed");
      continue;
    }
    if (result.decision === "accept")
      writeFileSync(mode === "file" ? "negado.txt" : "permitido.txt", "ok");
    notify("item/completed", {
      item: {
        id: String(id),
        type: mode === "file" ? "fileChange" : "commandExecution",
        status: result.decision === "accept" ? "completed" : "declined",
        aggregatedOutput: "SECRET_SENTINEL",
      },
    });
    if (mode !== "pair" || id === 1) finish();
  }
}
