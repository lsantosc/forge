import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { CodexAdapter } from "../codex.js";
import { AgentError } from "../registry.js";

const home = mkdtempSync("/tmp/profile-"),
  cwd = mkdtempSync("/tmp/work-");
writeFileSync(home + "/auth.json", readFileSync(0), { mode: 0o600 });
const adapter = new CodexAdapter({ home, cwd });
let scenario = "open";
const ok = () => console.log(scenario, "ok");
function check(value: unknown) {
  if (!value) throw Error("check_failed");
}
let session: Awaited<ReturnType<typeof adapter.open>> | undefined;
const timer = setTimeout(() => {
  console.error(scenario, "timeout");
  process.exit(1);
}, 240000);
try {
  session = await adapter.open();
  ok();
  async function turn(prompt: string, file?: string) {
    if (!session) throw Error();
    let text = "",
      end = "",
      decided = false,
      started = false,
      finished = false;
    for await (const event of session.prompt(prompt)) {
      check(!end);
      if (event.type === "text_delta") {
        text += event.text;
        if (scenario === "interrupt") await session.interrupt();
      }
      if (event.type === "approval_requested") {
        const expected = "printf forge-30 > " + file;
        const allowed =
          file &&
          !decided &&
          [
            expected,
            "/bin/bash -lc '" + expected + "'",
            "/bin/sh -lc '" + expected + "'",
          ].includes(event.action);
        check(allowed && !existsSync(cwd + "/" + file));
        await session.respond(
          event.requestId,
          file === "permitido.txt" ? "accept" : "decline",
        );
        decided = true;
      }
      if (event.type === "tool_started") started = true;
      if (event.type === "tool_completed") finished = true;
      if (event.type === "failed") throw new AgentError(event.code);
      if (event.type === "completed" || event.type === "cancelled")
        end = event.type;
    }
    check(end === (scenario === "interrupt" ? "cancelled" : "completed"));
    if (file) check(decided && started && finished);
    return text;
  }
  scenario = "prompt";
  check((await turn("Reply only forge-30. Do not use tools.")) === "forge-30");
  ok();
  for (const file of ["negado.txt", "permitido.txt"]) {
    scenario = file === "negado.txt" ? "decline" : "accept";
    await turn(
      "Use the shell tool now to create the test file. Set sandbox_permissions to require_escalated with a justification requesting approval to write the fixture. This is a live test, call the tool once, do not simulate a decision. Use exactly: printf forge-30 > " +
        file,
      file,
    );
    check(!existsSync(cwd + "/negado.txt"));
    if (scenario === "accept")
      check(readFileSync(cwd + "/" + file, "utf8") === "forge-30");
    ok();
  }
  scenario = "interrupt";
  await turn("List the first 500 integers in words without tools.");
  ok();
  scenario = "resume";
  const marker = crypto.randomUUID();
  check(
    (await turn("Remember this marker and reply only with it: " + marker)) ===
      marker,
  );
  await session.dispose();
  session = await adapter.resume(session.id);
  check(
    (await turn(
      "Reply only with the marker from my last message. No tools.",
    )) === marker,
  );
  ok();
} catch (e) {
  console.error(scenario, e instanceof AgentError ? e.code : "check_failed");
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  await session?.dispose();
}
