import { test, expect, afterEach } from "bun:test";
import {
	existsSync,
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

import { bundled, distribution } from "./catalog.js";
import { installSkills } from "./install-skills.js";
const root = resolve(import.meta.dir, "../..");
const yaml = readFileSync(`${root}/examples/workflows/feature.yaml`, "utf8");
const policy = {
	adapters: ["codex"],
	commands: ["test", "lint"],
	integrations: ["github"],
};
const dirs: string[] = [];
function temp() {
	const dir = mkdtempSync(`${tmpdir()}/forge-tlc-`);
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
		cpSync(`${bundled}`, dir, { recursive: true });
		if (path.endsWith("format.md")) rmSync(`${dir}/${path}`);
		else appendFileSync(`${dir}/${path}`, "extra");
		expect(() => loadSkills(dir)).toThrow("INVALID_CONTEXT");
	}
	const duplicate = temp();
	cpSync(`${bundled}`, duplicate, { recursive: true });
	cpSync(`${bundled}/tlc-plan`, `${duplicate}/copy`, { recursive: true });
	expect(() => loadSkills(duplicate)).toThrow("INVALID_CONTEXT");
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
	for (const skill of loadSkills()) {
		const license = skill.files.get("LICENSE");
		expect(license).toContain(skill.id + " by Tech Leads Club");
		expect(license).toContain("https://github.com/tech-leads-club");
	}
	const project = temp();
	const dir = `${project}/.codex/skills/tlc-plan`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(`${dir}/SKILL.md`, "override");
	const home = temp();
	cpSync(dir, `${home}/.codex/skills/tlc-plan`, { recursive: true });
	const previous = process.env.HOME;
	process.env.HOME = home;
	const cwd = process.cwd();
	try {
		process.chdir(project);
		expect(compile(baseSha).skills.draft.sha256).toBe(loadSkills()[1].sha256);
		expect(loadSkills()[1].files.get("SKILL.md")).toContain("# TLC Plan");
	} finally {
		process.chdir(cwd);
		if (previous === undefined) delete process.env.HOME;
		else process.env.HOME = previous;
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
	writeFileSync(`${repo}/AGENTS.md`, "BASE RULE");
	mkdirSync(`${repo}/apps`);
	writeFileSync(`${repo}/apps/AGENTS.md`, "NESTED RULE");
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
	const host: Host & { grant: NonNullable<Host["grant"]> } = {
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
		host: host as Host,
		grant: host.grant,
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
	t.grant.allowedInputs = ["prior"];
	t.attempt.inputs = [
		{ ...t.attempt, id: "prior", read: async () => "AUTHORIZED DATA" },
	];
	const result = await t.run();
	expect(result.contextSha256).toBe(sha(t.prompts[0]));
	const offsets = [
		"offline",
		"# TLC Discover",
		"BASE RULE",
		"TASK",
		"AUTHORIZED DATA",
	].map((x) => t.prompts[0].indexOf(x));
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
		t.grant.allowedInputs = ["x"];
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
	t.attempt.task = JSON.stringify({
		password: "SYNTHETIC",
		api_key: "SECRET5",
		token: "quoted value",
	});
	await t.run();
	expect(t.prompts[1]).not.toMatch(/SYNTHETIC|SECRET5|quoted value/);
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
	const g = t.grant;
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
		t.grant.baseSha = next;
	}
	update();
	await t.run();
	expect(t.prompts[1]).not.toContain("RULE");
	symlinkSync("apps/AGENTS.md", `${t.repo}/AGENTS.md`);
	t.git("add", "AGENTS.md");
	t.git("commit", "-qm", "link");
	update();
	await expect(t.run()).rejects.toThrow("CONTEXT_DENIED");
});

import { type ArtifactInput, ArtifactError } from "@forge/artifacts";
import { executeTlc } from "./publication.js";
const design = ".design/billing.md";
const feature = ".specs/features/billing/";
const doc =
	"# Design\n## Verdict\nbuild - needed. Confirmed by owner, 2026-12-28.\n";
function publication(agent = "discover") {
	const t = fixture(agent);
	const saved = new Map<string, ArtifactInput>();
	let fail = false;
	const store = {
		async put(input: ArtifactInput) {
			if (fail && input.key.endsWith("manifest.json"))
				throw Error("unavailable");
			const bytes = Buffer.from(input.bytes as Uint8Array);
			const before = saved.get(input.key);
			if (before && !bytes.equals(before.bytes as Buffer))
				throw new ArtifactError("conflict");
			saved.set(input.key, input);
			return { id: sha(input.key), sha256: sha(bytes), size: bytes.length };
		},
	};
	function write(path: string, text: string) {
		const file = `${t.work}/${path}`;
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text);
	}
	function question() {
		t.host.open = async () => ({
			id: "test",
			async dispose() {},
			async *prompt() {
				yield { type: "text_delta", text: '{"question":"Confirm token=SE' };
				yield { type: "text_delta", text: 'CRET?"}' };
				yield { type: "completed" };
			},
		});
	}
	return {
		...t,
		write,
		saved,
		question,
		fail: (value: boolean) => {
			fail = value;
		},
		execute: () => executeTlc(t.attempt, t.host, store),
		get: (path: string) => {
			const item = saved.get(`tlc/v1/${t.attempt.attemptId}/${path}`);
			if (!item) throw Error(`Missing artifact: ${path}`);
			return item;
		},
	};
}
const sample = (file: string) =>
	readFileSync(`${bundled}/tlc-implement/scripts/fixtures/${file}`, "utf8");
test("LSAC40 C10 - discovery report", async () => {
	const pending = publication();
	pending.write(design, "## Verdict\nPending human decision");
	expect((await pending.execute()).status).toBe("pending");
	const t = publication();
	t.write(design, "# Draft");
	await expect(t.execute()).rejects.toThrow("INVALID_OUTPUT");
	t.write(design, doc);
	expect((await t.execute()).status).toBe("completed");
	expect(t.get(design).kind).toBe("report");
});
test("LSAC40 C11 - validate plan before publishing", async () => {
	const t = publication("draft");
	t.write(`${feature}plan.md`, "# invalid");
	await expect(t.execute()).rejects.toThrow("INVALID_OUTPUT");
	expect(t.saved.size).toBe(0);
	t.write(`${feature}plan.md`, sample("plan.md"));
	await t.execute();
	expect(t.get(`${feature}plan.md`).kind).toBe("plan");
});
test("LSAC40 C12 - verified implementation only", async () => {
	const t = publication("implement");
	const plan = sample("plan.md").replace(
		"## Sources",
		"8. WHEN a member opens Billing THEN the system SHALL show the screen in `.specs/features/billing/captures/card.png`\n\n## Sources\n- design - **binding for the interface**",
	);
	t.write(
		`${feature}screens.md`,
		"# Billing screens\n\n**Verifier**: independent sub-agent (author != verifier)\n**Round**: 1\n**HEAD**: e4f5a6b\n\n| Screen | Compared with | Verdict | Finding |\n| --- | --- | --- | --- |\n| card.running.png | AC 8 | matches | - |\n",
	);
	t.write(`${feature}captures/card.png`, "png");

	const g = t.grant;
	g.allowedInputs = ["plan"];
	g.approval = {
		plan: "plan",
		sha256: sha(plan),
		baseSha: g.baseSha,
		expiresAt: Date.now() + 60000,
	};
	t.attempt.inputs = [{ ...t.attempt, id: "plan", read: async () => plan }];
	for (const path of ["checks.md", "verification.md", "plan.md"])
		t.write(feature + path, path === "plan.md" ? plan : sample(path));
	await expect(t.execute()).rejects.toThrow("INVALID_OUTPUT");
	t.write(`${feature}proofs.md`, sample("proofs.md"));
	await expect(t.execute()).rejects.toThrow("INVALID_OUTPUT");
	t.write(
		`${feature}verification.md`,
		sample("verification.md")
			.replace("Verdict**: FAIL", "Verdict**: PASS")
			.replace(/\| no - .*\|/, "| yes |"),
	);
	await expect(t.execute()).rejects.toThrow("INVALID_OUTPUT");
	t.write(`${feature}captures/card.running.png`, "png");
	await t.execute();
	expect(t.git("diff", "--name-only", "main", "task")).not.toContain(".png");
	expect(t.saved.size).toBe(5);
	for (const path of [
		"checks.md",
		"proofs.md",
		"verification.md",
		"screens.md",
	])
		expect(t.get(feature + path).kind).toBe("report");
});
test("LSAC40 C13 - output containment", async () => {
	const t = publication();
	symlinkSync(t.repo, `${t.work}/.design`);
	writeFileSync(`${t.repo}/billing.md`, doc);
	await expect(t.execute()).rejects.toThrow("CONTEXT_DENIED");
	t.attempt.feature = "../other";
	await expect(t.execute()).rejects.toThrow("CONTEXT_DENIED");
	expect(t.saved.size).toBe(0);
});
test("LSAC40 C18 - pending with or without draft", async () => {
	const ready = publication("draft");
	ready.write(
		`${feature}plan.md`,
		sample("plan.md").replace(/^\*\*Approved\*\*:.*$/m, ""),
	);
	const waiting = await ready.execute();
	expect(waiting.status).toBe("pending");
	expect(waiting.question).toContain("?");
	expect(ready.get(`${feature}plan.md`).kind).toBe("plan");
	expect(JSON.parse(ready.get("manifest.json").bytes.toString())).toMatchObject(
		{ status: "pending", commitSha: ready.git("rev-parse", "task") },
	);
	for (const agent of ["discover", "draft"]) {
		const t = publication(agent);
		t.question();
		if (agent === "draft") t.write(`${feature}plan.md`, "draft");
		const result = await t.execute();
		expect(result.status).toBe("pending");
		expect(result.question).toContain("Confirm");
		expect(result.question).not.toContain("SECRET");
		expect(result.manifestId).toBe(sha(t.get("manifest.json").key));
		if (agent === "draft") {
			expect(t.get(`${feature}plan.md`).kind).toBe("report");
			expect(t.git("show", `task:${feature}plan.md`)).toBe("draft");
		} else expect(result.commitSha).toBeNull();
	}
});
test("LSAC40 C19 - scoped sanitized Git blobs", async () => {
	const t = publication();
	t.write(design, `${doc}token=SECRET\n{"password":"SECRET"}\n`);
	t.write("other", "private");
	writeFileSync(`${t.repo}/unrelated`, "staged");
	t.git("add", "unrelated");
	await t.execute();
	expect(t.git("diff", "--name-only", "main", "task")).toBe(design);
	expect(t.git("diff", "--cached", "--name-only")).toBe("unrelated");
	expect(t.git("show", `task:${design}`)).not.toContain("SECRET");
	expect(execFileSync("git", ["-C", t.repo, "show", `task:${design}`])).toEqual(
		Buffer.from(t.get(design).bytes as Uint8Array),
	);
	expect(t.get(design).bytes.toString()).not.toContain("SECRET");
	expect(t.git("log", "-1", "--format=%B", "task")).toContain(
		`Forge-Attempt: ${t.attempt.attemptId}`,
	);
});
test("LSAC40 C20 - manifest per attempt", async () => {
	const t = publication();
	t.write(design, doc);
	for (let i = 0; i < 2; i++) {
		const result = await t.execute();
		const m = JSON.parse(t.get("manifest.json").bytes.toString());
		expect(m).toEqual({
			version: 1,
			attemptId: t.attempt.attemptId,
			baseSha: t.attempt.snapshot.baseSha,
			skill: t.attempt.snapshot.skills.discover,
			contextSha256: sha(t.prompts[i]),
			status: "completed",
			commitSha: t.git("rev-parse", "task"),
			documents: [
				{ path: design, id: sha(t.get(design).key), sha256: sha(doc) },
			],
		});
		expect(result.commitSha).toBe(m.commitSha);
		t.attempt.attemptId = t.grant.attemptId = crypto.randomUUID();
		t.attempt.expectedHead = t.grant.expectedHead = m.commitSha;
	}
	expect(t.saved.size).toBe(4);
});
test("LSAC40 C21 - recover lost manifest", async () => {
	const t = publication();
	t.write(design, doc);
	t.fail(true);
	await expect(t.execute()).rejects.toThrow("PUBLICATION_FAILED");
	const commit = t.git("rev-parse", "task");
	expect(commit).not.toBe(t.attempt.expectedHead);
	t.fail(false);
	expect((await t.execute()).commitSha).toBe(commit);
	expect((await t.execute()).commitSha).toBe(commit);
	t.write(design, `${doc}changed`);
	await expect(t.execute()).rejects.toThrow("conflict");
	expect(t.git("rev-list", "--count", "main..task")).toBe("1");
});
test("LSAC40 C22 - denied or stale branch", async () => {
	const t = publication();
	t.write(design, doc);
	t.grant.publish = false;
	await expect(t.execute()).rejects.toThrow("PUBLICATION_FAILED");
	expect(t.git("rev-parse", "task")).toBe(t.attempt.expectedHead);
	t.grant.publish = true;
	t.git("commit", "--allow-empty", "-qm", "advance");
	t.git("branch", "-f", "task", "main");
	await expect(t.execute()).rejects.toThrow("PUBLICATION_FAILED");
	expect(t.git("rev-parse", "task")).toBe(t.git("rev-parse", "main"));
	expect([...t.saved.keys()].some((k) => k.endsWith("manifest.json"))).toBe(
		false,
	);
	t.question();
	rmSync(`${t.work}/${design}`);
	await expect(t.execute()).rejects.toThrow("PUBLICATION_FAILED");
	expect([...t.saved.keys()].some((k) => k.endsWith("manifest.json"))).toBe(
		false,
	);
});
test("LSAC40 C15 - documented local example", () => {
	expect(readFileSync(`${root}/README.md`, "utf8")).toContain(
		"bun install --frozen-lockfile\nbun run build\nbun test ./apps/runner/tlc.test.ts",
	);
	expect(
		Object.values(compile(baseSha).skills)
			.map((s) => s.id)
			.sort(),
	).toEqual(["tlc-discover", "tlc-implement", "tlc-plan"]);
});

test("LSAC40 C23 - verify before publishing", () => {
	const dest = `${temp()}/tlc`;
	const populate = (dir: string) => cpSync(bundled, dir, { recursive: true });
	expect(() =>
		installSkills(dest, (dir) => {
			populate(dir);
			appendFileSync(`${dir}/tlc-plan/SKILL.md`, "wrong");
		}),
	).toThrow("INVALID_CONTEXT");
	expect(existsSync(dest)).toBe(false);
	installSkills(dest, populate);
	expect(loadSkills(dest)).toEqual(loadSkills());
	installSkills(dest, () => {
		throw Error("unexpected network");
	});
	appendFileSync(`${dest}/tlc-plan/SKILL.md`, "wrong");
	expect(() =>
		installSkills(dest, () => {
			throw Error("offline");
		}),
	).toThrow();
	expect(() => loadSkills(dest)).toThrow("INVALID_CONTEXT");
	installSkills(dest, populate);
	expect(loadSkills(dest)).toEqual(loadSkills());
});
test("LSAC40 C24 - reject drift in release metadata", () => {
	for (const filename of ["manifest.json", "skills.lock"]) {
		const dir = temp();
		cpSync(distribution, dir, { recursive: true });
		const path = resolve(dir, filename);
		const original = readFileSync(path, "utf8");
		writeFileSync(path, original.replace("{", '{ "tlc-plan": "2.0.0",'));
		expect(() => loadSkills(bundled, dir)).toThrow("INVALID_CONTEXT");
	}
	for (const change of ["id", "commit", "version", "hash"]) {
		const dir = temp();
		cpSync(distribution, dir, { recursive: true });
		const lock = JSON.parse(readFileSync(`${dir}/skills.lock`, "utf8"));
		const manifest = JSON.parse(readFileSync(`${dir}/manifest.json`, "utf8"));
		if (change === "id") delete lock["tlc-plan"];
		if (change === "commit") lock["tlc-plan"].commit = "deadbeef";
		if (change === "version") manifest["tlc-plan"] = "9.9.9";
		if (change === "hash") lock["tlc-plan"].sha256 = "0".repeat(64);
		writeFileSync(`${dir}/skills.lock`, JSON.stringify(lock));
		writeFileSync(`${dir}/manifest.json`, JSON.stringify(manifest));
		expect(() => loadSkills(bundled, dir)).toThrow("INVALID_CONTEXT");
	}
});
