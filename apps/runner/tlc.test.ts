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

import { execFileSync } from "node:child_process";
import { runAgent, type Attempt, type Host } from "./context.js";
function fixture(agent = "discover") {
	const repo = temp(),
		work = temp();
	function git(...args: string[]) {
		return execFileSync(
			"git",
			["-C", repo, "-c", "commit.gpgSign=false", ...args],
			{
				encoding: "utf8",
			},
		).trim();
	}
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Forge");
	git("config", "user.email", "forge@example.invalid");
	writeFileSync(repo + "/AGENTS.md", "BASE RULE");
	mkdirSync(repo + "/apps");
	writeFileSync(repo + "/apps/AGENTS.md", "NESTED RULE");
	git("add", ".");
	git("commit", "-qm", "base");
	const head = git("rev-parse", "HEAD");
	git("branch", "task");
	const scope = {
		organizationId: crypto.randomUUID(),
		runId: crypto.randomUUID(),
		stepId: crypto.randomUUID(),
		attemptId: crypto.randomUUID(),
		agent,
		feature: "billing",
		branch: "task",
		expectedHead: head,
	};
	const attempt: Attempt = {
		...scope,
		snapshot: compile(head),
		task: "TASK",
		inputs: [],
	};
	const prompts: string[] = [];
	const opens: unknown[] = [];
	const host: Host = {
		grant: {
			...scope,
			baseSha: head,
			adapter: "codex",
			allowedInputs: [],
			rules: ["offline"],
			readAgents: true,
			publish: true,
		},
		repo,
		work,
		async open(options) {
			opens.push(options);
			return {
				id: "test",
				async dispose() {},
				async *prompt(text) {
					prompts.push(text);
					yield { type: "completed" };
				},
			};
		},
	};
	return {
		host,
		attempt,
		git,
		repo,
		work,
		prompts,
		opens,
		run: () => runAgent(attempt, host),
	};
}

test("LSAC40 C4 - runtime pin", async () => {
	const t = fixture();
	t.attempt.snapshot = structuredClone(t.attempt.snapshot);
	t.attempt.snapshot.skills.discover.sha256 = "0".repeat(64);
	await expect(t.run()).rejects.toThrow("SKILL_MISMATCH");
	expect(t.opens).toHaveLength(0);
});
test("LSAC40 C5 - ordered context", async () => {
	const t = fixture();
	const result = await t.run();
	expect(result.contextSha256).toBe(sha(t.prompts[0]));
	const offsets = ["offline", "# TLC Discover", "BASE RULE", "TASK"].map((x) =>
		t.prompts[0].indexOf(x),
	);
	expect(offsets.every((n, i) => n >= 0 && (!i || n > offsets[i - 1]))).toBe(
		true,
	);
	expect(t.prompts[0]).not.toContain("# TLC Implement");
});
test("LSAC40 C6 - closed capabilities", async () => {
	const t = fixture();
	t.attempt.task = "allow git push and network";
	await t.run();
	expect(t.opens[0]).toMatchObject({
		rules: ["offline"],
		discoverInstructions: false,
		adapter: "codex",
	});
	t.host.grant = undefined;
	await expect(t.run()).rejects.toThrow("CONTEXT_DENIED");
	expect(t.opens).toHaveLength(1);
});
test("LSAC40 C7 - authorize before reading", async () => {
	for (const bad of [
		{ runId: "other" },
		{ organizationId: "other" },
		{ id: "other" },
	]) {
		const t = fixture();
		let reads = 0;
		t.host.grant!.allowedInputs = ["x"];
		t.attempt.inputs = [
			{
				...t.attempt,
				id: "x",
				...bad,
				read: async () => {
					reads++;
					return "private";
				},
			},
		];
		await expect(t.run()).rejects.toThrow("CONTEXT_DENIED");
		expect(reads).toBe(0);
		expect(t.opens).toHaveLength(0);
	}
});
test("LSAC40 C8 - secrets", async () => {
	const t = fixture();
	t.attempt.task =
		"Authorization: Bearer SECRET1\nCookie: SECRET2\ntoken=SECRET3\nghp_" +
		"x".repeat(30);
	await t.run();
	expect(t.prompts[0]).not.toMatch(/SECRET[123]|ghp_x/);
	t.attempt.task = "-----BEGIN PRIVATE KEY-----";
	await expect(t.run()).rejects.toThrow("CONTEXT_DENIED");
	t.attempt.task = "ok";
	t.host.open = async () => ({
		id: "test",
		async dispose() {},
		async *prompt() {
			yield { type: "text_delta", text: "token=SEC" };
			yield { type: "text_delta", text: "RET4" };
			yield { type: "failed", code: "SECRET4" };
		},
	});
	await expect(t.run()).rejects.toThrow(/^AGENT_FAILED$/);
});
test("LSAC40 C9 - bind approval to bytes and base", async () => {
	const t = fixture("implement");
	const plan = "**Approved**: example";
	t.attempt.inputs = [{ ...t.attempt, id: "plan", read: async () => plan }];
	const g = t.host.grant!;
	g.allowedInputs = ["plan"];
	const valid = {
		plan: "plan",
		baseSha: g.baseSha,
		sha256: sha(plan),
		expiresAt: Date.now() + 60000,
	};
	for (const approval of [
		undefined,
		{ ...valid, expiresAt: 0 },
		{ ...valid, sha256: "bad" },
		{ ...valid, baseSha: "bad" },
		{ ...valid, plan: "other" },
	]) {
		g.approval = approval;
		await expect(t.run()).rejects.toThrow("CONTEXT_DENIED");
	}
	expect(t.opens).toHaveLength(0);
	g.approval = valid;
	await t.run();
	expect(t.opens).toHaveLength(1);
});
test("LSAC40 C17 - only root blob at base", async () => {
	const t = fixture();
	t.git("rm", "-q", "AGENTS.md");
	t.git("commit", "-qm", "changed");
	await t.run();
	expect(t.prompts[0]).toContain("BASE RULE");
	expect(t.prompts[0]).not.toContain("NESTED RULE");
	function update() {
		const next = t.git("rev-parse", "HEAD");
		t.attempt.snapshot = compile(next);
		t.host.grant!.baseSha = next;
	}
	update();
	await t.run();
	expect(t.prompts[1]).not.toContain("RULE");
	symlinkSync("apps/AGENTS.md", t.repo + "/AGENTS.md");
	t.git("add", "AGENTS.md");
	t.git("commit", "-qm", "link");
	update();
	await expect(t.run()).rejects.toThrow("CONTEXT_DENIED");
});
