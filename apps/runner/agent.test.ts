import { expect, test } from "bun:test";
import { AgentRegistry } from "./registry.js";

function setup() {
  const registry = new AgentRegistry();
  const adapter = {
    id: "fake",
    capabilities: ["approval", "interrupt"] as const,
    open: async () => {
      throw Error("unexpected open");
    },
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
});
