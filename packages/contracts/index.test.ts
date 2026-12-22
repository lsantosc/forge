import { expect, test } from "bun:test";
import { appName } from "./index.js";

test("aceita apenas os cinco identificadores do Forge", () => {
  for (const name of ["api", "cli", "runner", "web", "workflow-worker"]) {
    expect(appName.parse(name)).toBe(name);
  }
  for (const value of ["worker", "API", "", " api", null, 1]) {
    expect(appName.safeParse(value).success).toBe(false);
  }
});
