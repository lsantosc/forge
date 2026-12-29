import { expect, test } from "bun:test";
import { scripts } from "../package.json";

function nx(...args: string[]) {
  const result = Bun.spawnSync(["bun", "run", "nx", ...args, "--json"]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString());
}

test("installation checks the lock and database tests require a successful API build", () => {
  expect(scripts.postinstall).toBe("bun scripts/check-lock.ts");
  expect(scripts["test:db"]).toBe("bun run nx run @forge/api:build && bun packages/db/test-db.ts");
});

const suites = ["api", "cli", "contracts", "runner", "web", "workflow-worker"].map((name) => `@forge/${name}`);

for (const project of suites) {
  test(`${project} always executes its selected tests`, () => {
    const { targets } = nx("show", "project", project);
    expect(targets.test.cache).toBe(false);
    if (project === "@forge/web") expect(targets.build.cache).toBe(false);
  });
}

for (const file of [
  "package.json",
  "bun.lock",
  "nx.json",
  "packages/tsconfig/base.json",
  "tests/entry.test.ts",
  "skills/manifest.json",
  "skills/skills.lock",
]) {
  test(`${file} selects every test suite`, () => {
    const projects = nx("show", "projects", "--affected", "--withTarget=test", `--files=${file}`);
    expect(projects.sort()).toEqual(suites);
  });
}
