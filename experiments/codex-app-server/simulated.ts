// Somente para o teste de transporte. Não executa comandos do modelo.
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
const scenario = process.argv[2];
const threadId = "fixture";
let turnId = "";
let file = "";
const send = (m: unknown) => console.log(JSON.stringify(m));
function event(method: string, status?: string) {
  send({ method, params: { threadId, turnId, turn: { id: turnId, status } } });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result: unknown) => send({ id, result });
  switch (method) {
    case "initialize":
      reply({ simulated: true });
      break;
    case "initialized":
      break;
    case "account/read":
      if (scenario === "error") {
        console.error("SENTINEL_SECRET");
        send({ id, error: { code: -1, message: "SENTINEL_SECRET" } });
      } else
        reply({ account: scenario === "missing" ? null : { type: "chatgpt" } });
      break;
    case "thread/start":
    case "thread/resume":
      reply({ thread: { id: threadId } });
      break;
    case "turn/start": {
      if (process.argv[3]) await Bun.write(process.argv[3], "prompt");
      const prompt = params.input[0].text;
      turnId = crypto.randomUUID();
      event("turn/started");
      reply({ turn: { id: turnId } });
      event("item/started");
      if (prompt.startsWith("List")) break;
      if (prompt.includes("printf")) {
        if (scenario === "early" && prompt.endsWith("permitido.txt"))
          await Bun.write("permitido.txt", "early");
        file = prompt.split(" ").at(-1);
        send({
          method: "item/commandExecution/requestApproval",
          id: 1,
          params: {
            kind: "command",
            cwd: process.cwd(),
            threadId,
            turnId,
            command: "printf forge-17 > " + file,
          },
        });
      } else event("turn/completed", "completed");
      break;
    }
    case "turn/interrupt":
      assert.equal(params.turnId, turnId);
      reply({});
      event("turn/completed", "interrupted");
      break;
    default:
      assert.equal(
        result.decision,
        file === "negado.txt" ? "decline" : "accept",
      );
      if (result.decision === "accept")
        await Bun.write("permitido.txt", "forge-17");
      event("turn/completed", "completed");
  }
}
