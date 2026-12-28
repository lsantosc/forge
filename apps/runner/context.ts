import type { AgentSession, WorkflowSnapshot } from "@forge/contracts";
import { sanitizeArtifact } from "@forge/artifacts";
import { execFileSync } from "node:child_process";
import { loadSkills, sha } from "./skills.js";

type Scope = {
	organizationId: string;
	runId: string;
	stepId: string;
	attemptId: string;
	agent: string;
	feature: string;
	branch: string;
	expectedHead: string;
};
export type Attempt = Scope & {
	snapshot: WorkflowSnapshot;
	task: string;
	inputs: {
		organizationId: string;
		runId: string;
		id: string;
		read(): Promise<string>;
	}[];
};
type Grant = Scope & {
	baseSha: string;
	adapter: string;
	rules: string[];
	allowedInputs: string[];
	readAgents: boolean;
	publish: boolean;
	approval?: {
		plan: string;
		baseSha: string;
		sha256: string;
		expiresAt: number;
	};
};
// Supplied only by the trusted orchestrator and sandbox, never from YAML or agent events.
export type Host = {
	repo: string;
	work: string;
	grant?: Grant;
	open(options: {
		adapter: string;
		rules: readonly string[];
		discoverInstructions: false;
		files: ReadonlyMap<string, string>;
	}): Promise<AgentSession>;
};
function denied(): never {
	throw Error("CONTEXT_DENIED");
}
export function clean(text: string) {
	if (/-----BEGIN [^-]*PRIVATE KEY-----|\0/i.test(text)) denied();
	return sanitizeArtifact(
		Buffer.from(
			text
				.replace(
					/(["'](?:[\w-]*(?:password|token|secret|api[_-]?key)|authorization|cookie)["']\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,}\s]+)/gi,
					'$1"[REDACTED]"',
				)
				.replace(/\bBearer\s+[^\s]+/gi, "Bearer [REDACTED]"),
		),
	).toString();
}
export function git(
	repo: string,
	args: string[],
	index?: string,
	input?: Buffer,
) {
	return execFileSync(
		"git",
		[
			"--no-replace-objects",
			"-C",
			repo,
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{
			env: {
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_INDEX_FILE: index,
				GIT_AUTHOR_NAME: "Forge",
				GIT_AUTHOR_EMAIL: "forge@localhost",
				GIT_COMMITTER_NAME: "Forge",
				GIT_COMMITTER_EMAIL: "forge@localhost",
			},
			input,
			stdio: ["pipe", "pipe", "pipe"],
			timeout: 10000,
		},
	).toString();
}
function agents(repo: string, base: string) {
	const entry = git(repo, ["ls-tree", base, "--", "AGENTS.md"]);
	if (!entry) return "";
	if (!/^100(644|755) blob /.test(entry)) denied();
	return clean(git(repo, ["cat-file", "blob", `${base}:AGENTS.md`]));
}
export function authorize(a: Attempt, h: Host) {
	const g = h.grant;
	const step = a.snapshot.steps.find((s) => s.id === a.agent);
	if (
		!g ||
		step?.type !== "agent" ||
		step.adapter !== g.adapter ||
		g.baseSha !== a.snapshot.baseSha ||
		!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(g.baseSha) ||
		!/^[a-z0-9][a-z0-9_-]*$/.test(a.feature) ||
		!/^[-a-f0-9]{36}$/i.test(a.attemptId) ||
		!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(a.expectedHead)
	)
		denied();
	for (const key of [
		"organizationId",
		"runId",
		"stepId",
		"attemptId",
		"agent",
		"feature",
		"branch",
		"expectedHead",
	] as const)
		if (a[key] !== g[key]) denied();
	const seen = new Set<string>();
	for (const item of a.inputs) {
		if (
			item.organizationId !== a.organizationId ||
			item.runId !== a.runId ||
			!g.allowedInputs.includes(item.id) ||
			seen.has(item.id)
		)
			denied();
		seen.add(item.id);
	}
	return { g, step };
}
export async function runAgent(a: Attempt, h: Host) {
	const { g, step } = authorize(a, h);
	const pin = a.snapshot.skills[step.id];
	let skill: ReturnType<typeof loadSkills>[number] | undefined;
	try {
		skill = loadSkills().find((s) => s.id === step.skill);
	} catch {
		throw Error("SKILL_MISMATCH");
	}
	if (!skill || pin?.id !== skill.id || pin.sha256 !== skill.sha256)
		throw Error("SKILL_MISMATCH");
	let prompt: string;
	try {
		const inputs = await Promise.all(
			a.inputs.map(async (item) => ({
				id: item.id,
				text: clean(await item.read()),
			})),
		);
		const rules = g.rules.map(clean);
		const instructions = clean(skill.instructions);
		const guidance = g.readAgents ? agents(h.repo, g.baseSha) : "";
		prompt = JSON.stringify({
			rules,
			instructions,
			guidance,
			feature: a.feature,
			task: clean(a.task),
			inputs,
			response:
				'If human input is required, reply only with JSON {"question":"..."}.',
		});
		if (step.skill === "tlc-implement") {
			const approval = g.approval;
			const plan = inputs.find((i) => i.id === step.plan);
			if (
				!approval ||
				!plan ||
				approval.plan !== step.plan ||
				approval.baseSha !== g.baseSha ||
				!(approval.expiresAt > Date.now()) ||
				approval.sha256 !== sha(plan.text)
			)
				denied();
		}
	} catch {
		return denied();
	}
	try {
		const session = await h.open({
			adapter: step.adapter,
			rules: Object.freeze([...g.rules]),
			discoverInstructions: false,
			files: skill.files,
		});
		let text = "";
		try {
			for await (const event of session.prompt(prompt)) {
				if (event.type === "text_delta") text += event.text;
				if (event.type === "completed") {
					let question: string | undefined;
					if (text.trimStart().startsWith("{")) {
						const reply = JSON.parse(text);
						if (typeof reply?.question !== "string" || !reply.question.trim())
							throw Error();
						question = clean(reply.question);
					}
					return { contextSha256: sha(prompt), question, skill: pin };
				}
				if (
					event.type === "failed" ||
					event.type === "cancelled" ||
					event.type === "approval_requested"
				)
					break;
			}
			throw Error();
		} finally {
			await session.dispose();
		}
	} catch {
		throw Error("AGENT_FAILED");
	}
}
