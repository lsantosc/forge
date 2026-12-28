import { test, expect, afterEach } from "bun:test";
import {
	mkdtempSync,
	cpSync,
	rmSync,
	readFileSync,
	writeFileSync,
	symlinkSync,
	mkdirSync,
	appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { compileTlc, loadSkills, sha } from "./skills.js";

const root = resolve(import.meta.dir, "../..");
const yaml = readFileSync(root + "/examples/workflows/feature.yaml", "utf8");
const policy = {
	adapters: ["codex"],
	commands: ["test", "lint"],
	integrations: ["github"],
};
const dirs: string[] = [];
function temp() {
	const dir = mkdtempSync(tmpdir() + "/forge-tlc-");
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const baseSha = "a".repeat(40);
test("LSAC40 C1 - pinned releases", () => {
	expect(loadSkills().map((s) => [s.id, s.version])).toEqual([
		["tlc-discover", "0.8.0"],
		["tlc-plan", "1.1.1"],
		["tlc-implement", "1.2.0"],
	]);
	for (const skill of loadSkills()) {
		expect(skill.files.get("LICENSE")).toContain("CC-BY-4.0");
		expect(skill.sha256).toMatch(/^[0-9a-f]{64}$/);
	}
});
test("LSAC40 C2 - invalid inventory", () => {
	for (const path of [
		"tlc-discover/references/document-format.md",
		"tlc-plan/scripts/validate_plan.py",
		"tlc-implement/SKILL.md",
		"tlc-plan/unlisted",
	]) {
		const dir = temp();
		cpSync(root + "/tlc", dir, { recursive: true });
		if (path.endsWith("format.md")) rmSync(dir + "/" + path);
		else appendFileSync(dir + "/" + path, "extra");
		expect(() => loadSkills(dir)).toThrow("INVALID_CONTEXT");
	}
	const bad = {
		ok: false as const,
		error: { code: "INVALID_CONTEXT" as const, path: "/skills" },
	};
	expect(
		compileTlc(yaml.replace("tlc-discover", "other"), { baseSha, policy }),
	).toEqual(bad);
});
function compile(baseSha: string, source = yaml) {
	const result = compileTlc(source, { baseSha, policy });
	if (!result.ok) throw Error(JSON.stringify(result.error));
	return result.snapshot;
}
test("LSAC40 C3 - ids per agent", () => {
	const snapshot = compile(baseSha, yaml.replace("tlc-discover", "tlc-plan"));
	expect(Object.keys(snapshot.skills)).toEqual([
		"discover",
		"draft",
		"implement",
	]);
	expect(snapshot.skills.discover).toEqual(snapshot.skills.draft);
	expect(Object.isFrozen(snapshot.skills)).toBe(true);
});
test("LSAC40 C16 - bundled source only", () => {
	const project = temp();
	const dir = project + "/.codex/skills/tlc-plan";
	mkdirSync(dir, { recursive: true });
	writeFileSync(dir + "/SKILL.md", "override");
	const cwd = process.cwd();
	try {
		process.chdir(project);
		expect(compile(baseSha).skills.draft.sha256).toBe(loadSkills()[1].sha256);
		expect(loadSkills()[1].files.get("SKILL.md")).toContain("# TLC Plan");
	} finally {
		process.chdir(cwd);
	}
});
