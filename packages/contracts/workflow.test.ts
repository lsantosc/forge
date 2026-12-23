import { expect, test, spyOn } from "bun:test";
import { compileWorkflow } from "./index.js";

const feature = await Bun.file(
  new URL("../../examples/workflows/feature.yaml", import.meta.url),
).text();
const sha256 = "a".repeat(64);
const context = {
  baseSha: "b".repeat(40),
  policy: {
    adapters: ["codex"],
    commands: ["lint", "test"],
    integrations: ["github"],
  },
  skills: {
    discover: { id: "tlc-discover", sha256 },
    draft: { id: "tlc-plan", sha256 },
    implement: { id: "tlc-implement", sha256 },
  },
};
const lint = { id: "lint", type: "command", commandId: "lint" };
const doc = (...steps: unknown[]) =>
  JSON.stringify({ version: 1, id: "demo", steps });
const simple = { ...context, skills: {} };
function fail(
  text: string,
  code: string,
  ctx: unknown = context,
  path?: string,
) {
  const result = compileWorkflow(text, ctx);
  expect(result).toMatchObject({
    ok: false,
    error: { code, ...(path === undefined ? {} : { path }) },
  });
  expect(result).not.toHaveProperty("snapshot");
  return result;
}
function ok(text = feature, ctx: unknown = context) {
  const r = compileWorkflow(text, ctx);
  if (!r.ok) throw Error(JSON.stringify(r.error));
  return r.snapshot;
}
test("LSAC37 C1 - YAML", () => {
  for (const prefix of [
    "steps: [\n",
    "version: 1\n",
    "---\nx: 1\n---\n",
    "x: &a 1\ny: *a\n",
    "x: !!str hi\n",
    "<<: {}\n",
    "x: &a 2\n",
  ])
    fail(prefix + feature, "INVALID_YAML");
});
test("LSAC37 C2 - version", () => {
  for (const value of ["", "version: '1'", "version: 2"])
    fail(
      feature.replace("version: 1", value),
      "UNSUPPORTED_VERSION",
      context,
      "/version",
    );
});
test("LSAC37 C3 - schema", () => {
  fail(doc(), "INVALID_SCHEMA", simple, "/steps");
  fail(
    doc({ ...lint, type: "shell" }),
    "INVALID_SCHEMA",
    simple,
    "/steps/0/type",
  );
  const agent = { id: "work", type: "agent", adapter: "codex" };
  for (const step of [
    { ...agent, skill: "tlc-implement" },
    { ...agent, skill: "tlc-plan", plan: "other" },
  ]) {
    fail(doc(step), "INVALID_SCHEMA", simple, "/steps/0/plan");
  }
  fail(doc({ ...lint, token: "x" }), "INVALID_SCHEMA", simple);
  fail(doc({ ...lint, argv: ["bash"] }), "INVALID_SCHEMA", simple);
});
test("LSAC37 C4 - redaction", () => {
  const secret = "secretSentinel";
  const logs = ["log", "warn", "error"].map((k) =>
    spyOn(console, k as "log").mockImplementation(() => {}),
  );
  try {
    for (const text of [
      doc({ ...lint, [secret]: secret }),
      "steps: [" + secret,
    ])
      expect(JSON.stringify(compileWorkflow(text, simple))).not.toContain(
        secret,
      );
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  } finally {
    for (const log of logs) log.mockRestore();
  }
});
test("LSAC37 C5 - duplicate", () =>
  fail(feature.replace("id: plan,", "id: draft,"), "DUPLICATE_ID"));
test("LSAC37 C6 - references", () => {
  for (const text of [
    feature.replace("[discover]", "[missing]"),
    feature.replace("source: draft", "source: test"),
    feature.replace(
      "  - {id: approve, type: approval, plan: plan, needs: [plan]}",
      `  - {id: precheck, type: command, commandId: lint, needs: [plan]}
  - {id: approve, type: approval, plan: precheck, needs: [precheck]}`,
    ),
  ])
    fail(text, "INVALID_REFERENCE");
  ok(doc({ ...lint, id: "a", needs: ["lint"] }, lint), simple);
});
test("LSAC37 C7 - cycles", () => {
  fail(doc({ ...lint, needs: ["lint"] }), "CYCLE", simple);
  fail(
    doc(
      lint,
      ...["a", "b", "c"].map((id, i) => ({
        ...lint,
        id,
        needs: [["b", "c", "a"][i]],
      })),
    ),
    "CYCLE",
    simple,
  );
});
test("LSAC37 C8 - barrier", () => {
  expect(ok().steps.find((x) => x.id === "join")?.needs).toEqual([
    "lint",
    "test",
  ]);
  fail(feature.replace("[test, lint]", "[test]"), "INVALID_SCHEMA");
});
test("LSAC37 C9 - branches", () => {
  expect(
    ok()
      .steps.slice(-2)
      .map((x) => x.when?.equals),
  ).toEqual([true, false]);
  fail(feature.replace("equals: false", "equals: true"), "INVALID_BRANCH");
  fail(
    feature + "  - {id: invalid, type: parallel, needs: [publish, report]}\n",
    "INVALID_BRANCH",
  );
});
const expr = feature.slice(
  feature.indexOf("      all:"),
  feature.indexOf("  - {id: publish"),
);
test("LSAC37 C10 - expressions", () => {
  for (const value of ["{all: []}", "'exit()'", "{call: exit}"])
    fail(feature.replace(expr, "      " + value + "\n"), "INVALID_SCHEMA");
  const nested = {
    all: [
      { eq: [{ step: "lint", field: "status" }, "completed"] },
      { not: { any: [{ eq: [{ step: "test", field: "status" }, "failed"] }] } },
    ],
  };
  expect(
    ok(feature.replace(expr, "      " + JSON.stringify(nested) + "\n"))
      .steps[8],
  ).toMatchObject({ expr: nested });
});
test("LSAC37 C11 - ancestors", () => {
  fail(feature.replace("needs: [join]", "needs: [test]"), "INVALID_REFERENCE");
  ok();
});
test("LSAC37 C12 - policy", () => {
  for (const key of Object.keys(context.policy))
    fail(feature, "NOT_ALLOWED", {
      ...context,
      policy: { ...context.policy, [key]: [] },
    });
});
test("LSAC37 C13 - approval", () => {
  fail(feature.replace("[approve]", "[plan]"), "MISSING_APPROVAL");
  fail(
    feature.replace(
      "plan: plan, needs: [approve]",
      "plan: other, needs: [approve, other]",
    ) + "  - {id: other, type: artifact, source: draft, needs: [draft]}\n",
    "MISSING_APPROVAL",
  );
  const split = feature
    .replace(
      "  - {id: approve",
      `  - {id: choose, type: condition, needs: [plan], expr: {eq: [{step: draft, field: status}, completed]}}
  - {id: fallback, type: command, commandId: lint, needs: [choose], when: {condition: choose, equals: true}}
  - {id: approve`,
    )
    .replace(
      "needs: [approve]",
      "needs: [choose], when: {condition: choose, equals: false}",
    );
  fail(
    split.replace(
      "plan: plan, needs: [plan]",
      "plan: plan, needs: [choose], when: {condition: choose, equals: true}",
    ),
    "MISSING_APPROVAL",
  );
  ok(split.replace("needs: [plan], expr", "needs: [approve], expr"));
  const approved = split
    .replace("needs: [plan], expr", "needs: [approve], expr")
    .replace(
      "fallback, type: command, commandId: lint",
      "fallback, type: agent, adapter: codex, skill: tlc-implement, plan: plan",
    );
  const snapshot = ok(approved, {
    ...context,
    skills: { ...context.skills, fallback: context.skills.implement },
  });
  expect(
    snapshot.steps
      .filter((s) => s.type === "agent" && s.skill === "tlc-implement")
      .map((s) => s.when?.equals),
  ).toEqual([true, false]);
});
test("LSAC37 C14 - context", () => {
  for (const change of [
    { baseSha: "abc" },
    { skills: {} },
    { policy: { ...context.policy, token: "x" } },
    ...["bad", "tlc-plan"].map((id) => ({
      skills: {
        ...context.skills,
        draft: { id, sha256: id === "bad" ? sha256 : "" },
      },
    })),
  ])
    fail(feature, "INVALID_CONTEXT", { ...context, ...change });
});
test("LSAC37 C15 - context copy", () => {
  const skills = { ...context.skills, second: context.skills.discover };
  expect(
    ok(
      feature +
        "  - {id: second, type: agent, adapter: codex, skill: tlc-discover}\n",
      { ...context, skills },
    ),
  ).toMatchObject({ ...context, skills });
});
test("LSAC37 C16 - stable bytes", () => {
  const a = { ...lint, id: "a", needs: ["b"] },
    b = { ...lint, id: "b" },
    z = { ...lint, id: "z" };
  const first = ok(doc(z, b, a), simple);
  expect(first.steps.map((x) => x.id)).toEqual(["b", "a", "z"]);
  expect(JSON.stringify(first)).toBe(JSON.stringify(ok(doc(a, b, z), simple)));
  expect(JSON.stringify(ok())).toBe(
    JSON.stringify(
      ok(
        feature
          .replace("[test, lint]", "[lint, test]")
          .replace("version: 1\nid: feature", "id: feature\nversion: 1"),
        {
          ...context,
          policy: { ...context.policy, commands: ["test", "lint"] },
        },
      ),
    ),
  );
});
test("LSAC37 C17 - frozen", () => {
  const input = structuredClone(context),
    snapshot = ok(feature, input),
    before = JSON.stringify(snapshot);
  input.policy.commands.pop();
  expect(() => snapshot.policy.commands.pop()).toThrow();
  function frozen(v: unknown) {
    if (v && typeof v === "object") {
      expect(Object.isFrozen(v)).toBe(true);
      Object.values(v).forEach(frozen);
    }
  }
  frozen(snapshot);
  expect(JSON.stringify(snapshot)).toBe(before);
});
test("LSAC37 C18 - feature", () => {
  const eq = (step: string) => ({
    eq: [{ step, field: "status" }, "completed"],
  });
  expect(ok()).toEqual({
    ...context,
    version: 1,
    id: "feature",
    steps: [
      {
        id: "discover",
        type: "agent",
        adapter: "codex",
        skill: "tlc-discover",
        needs: [],
      },
      {
        id: "draft",
        type: "agent",
        adapter: "codex",
        skill: "tlc-plan",
        needs: ["discover"],
      },
      { id: "plan", type: "artifact", source: "draft", needs: ["draft"] },
      { id: "approve", type: "approval", plan: "plan", needs: ["plan"] },
      {
        id: "implement",
        type: "agent",
        adapter: "codex",
        skill: "tlc-implement",
        plan: "plan",
        needs: ["approve"],
      },
      { ...lint, needs: ["implement"] },
      { id: "test", type: "command", commandId: "test", needs: ["implement"] },
      { id: "join", type: "parallel", needs: ["lint", "test"] },
      {
        id: "passed",
        type: "condition",
        needs: ["join"],
        expr: { all: [eq("lint"), eq("test")] },
      },
      {
        id: "publish",
        type: "integration",
        integrationId: "github",
        needs: ["passed"],
        when: { condition: "passed", equals: true },
      },
      {
        id: "report",
        type: "artifact",
        source: "test",
        needs: ["passed"],
        when: { condition: "passed", equals: false },
      },
    ],
  });
});
test("LSAC37 C19 - README", async () => {
  const readme = await Bun.file(
    new URL("../../README.md", import.meta.url),
  ).text();
  expect(readme).toContain("bun test ./packages/contracts/workflow.test.ts");
  expect(readme).toContain("examples/workflows/feature.yaml");
  ok();
});
