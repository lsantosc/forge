import { execFileSync } from "node:child_process";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { ArtifactError, type ArtifactService } from "@forge/artifacts";
import {
	authorize,
	clean,
	git,
	runAgent,
	type Attempt,
	type Host,
} from "./context.js";
import { loadSkills, sha } from "./skills.js";

type Document = { path: string; kind: "plan" | "report"; bytes: Buffer };
type Outcome = Awaited<ReturnType<typeof runAgent>>;
function invalid(): never {
	throw Error("INVALID_OUTPUT");
}

// The sandbox has stopped before collection. Only read regular, single-link files.
function read(root: string, path: string, binary = false) {
	let file = root;
	for (const part of path.split("/")) {
		if (!lstatSync(file).isDirectory()) throw Error("CONTEXT_DENIED");
		file += `/${part}`;
		if (!lstatSync(file, { throwIfNoEntry: false })) return;
	}
	const stat = lstatSync(file);
	if (!stat.isFile() || stat.nlink !== 1) throw Error("CONTEXT_DENIED");
	return binary
		? readFileSync(file)
		: Buffer.from(clean(readFileSync(file, "utf8")));
}

function validate(id: string, feature: string, docs: Document[]) {
	const dir = mkdtempSync(`${tmpdir()}/forge-check-`);
	try {
		const skill = loadSkills().find((s) => s.id === id);
		if (!skill) return false;
		const script =
			id === "tlc-plan" ? "validate_plan" : "validate_verification";
		for (const [path, text] of skill.files) {
			if (path.startsWith("scripts/") && path.endsWith(".py"))
				writeFileSync(`${dir}/${path.slice(8)}`, text);
		}
		for (const doc of docs) {
			mkdirSync(dirname(`${dir}/${doc.path}`), { recursive: true });
			writeFileSync(`${dir}/${doc.path}`, doc.bytes);
		}
		execFileSync("python3", ["-B", `${script}.py`, "--root", dir, feature], {
			cwd: dir,
			env: { PATH: process.env.PATH },
			stdio: "pipe",
			timeout: 10000,
		});
		return true;
	} catch {
		return false;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
function collect(
	root: string,
	feature: string,
	{ skill, question }: Outcome,
	approvedHash?: string,
) {
	const docs: Document[] = [];
	const prefix = `.specs/features/${feature}/`;
	function include(path: string, optional = false) {
		const bytes = read(root, path);
		if (!bytes) {
			if (!optional) invalid();
			return;
		}
		docs.push({ path, kind: "report", bytes });
	}
	if (skill.id === "tlc-discover") {
		include(`.design/${feature}.md`, !!question);
		if (!question) {
			const verdict = docs[0].bytes
				.toString()
				.split(/^## Verdict[ \t]*\r?$/m)[1]
				?.split(/^## /m)[0]
				.trim();
			if (!verdict) invalid();
			if (
				!/^already committed [-–—] see Situation/i.test(verdict) &&
				!/^((build|smaller or different|not now|do not build)\b[\s\S]*\bConfirmed by [^\n]+, \d{4}-\d{2}-\d{2})/i.test(
					verdict,
				)
			)
				question = "Qual é a decisão de discovery e quem a confirmou?";
		}
	} else if (skill.id === "tlc-plan") {
		include(`${prefix}plan.md`, !!question);
		if (docs.length && validate(skill.id, feature, docs)) {
			docs[0].kind = "plan";
			if (
				!/^\*\*Approved\*\*: \d{4}-\d{2}-\d{2} - user: ".+"$/m.test(
					docs[0].bytes.toString(),
				)
			)
				question ??= "Aprova o plano?";
		} else if (!question) invalid();
	} else {
		if (question) invalid();
		for (const file of ["checks.md", "proofs.md", "verification.md"])
			include(prefix + file);
		include(`${prefix}screens.md`, true);
		const plan = read(root, `${prefix}plan.md`);
		if (
			!plan ||
			sha(plan) !== approvedHash ||
			!/^\*\*Verdict\*\*: PASS[ \t]*$/m.test(docs[2].bytes.toString())
		)
			invalid();
		const evidence: Document[] = [
			...docs,
			{ path: `${prefix}plan.md`, kind: "plan", bytes: plan },
		];
		// Copy only the approved feature's cited images for the isolated validator.
		for (const [, cited] of plan
			.toString()
			.split("\n")
			.filter((line) => !line.includes("non-binding"))
			.join("\n")
			.matchAll(/`([^`\s]+\.(?:png|jpe?g|webp|gif))`/gi)) {
			const path = cited.startsWith("captures/") ? prefix + cited : cited;
			if (
				!path.startsWith(`${prefix}captures/`) ||
				!/^[-a-zA-Z0-9_.]+$/.test(path.slice(`${prefix}captures/`.length))
			)
				invalid();
			for (const image of [path, path.replace(/\.[^.]+$/, ".running.png")]) {
				const bytes = read(root, image, true);
				if (!bytes) invalid();
				evidence.push({ path: image, kind: "report", bytes });
			}
		}
		if (!validate(skill.id, feature, evidence)) invalid();
	}
	return { docs, question };
}

function commit(a: Attempt, repo: string, docs: Document[]) {
	const dir = mkdtempSync(`${tmpdir()}/forge-index-`);
	const run = (args: string[], input?: Buffer) =>
		git(repo, args, `${dir}/index`, input).trim();
	try {
		const ref = `refs/heads/${a.branch}`;
		run(["check-ref-format", ref]);
		const trailer = `Forge-Attempt: ${a.attemptId}`;
		const parent = a.expectedHead;
		if (!docs.length) {
			if (run(["rev-parse", "--verify", ref]) !== parent) throw Error();
			return null;
		}
		run(["read-tree", parent]);
		for (const { path, bytes } of docs) {
			const blob = run(["hash-object", "-w", "--stdin"], bytes);
			run(["update-index", "--add", "--cacheinfo", "100644", blob, path]);
		}
		const tree = run(["write-tree"]);
		// Reconstruct the entire expected tree, including untouched paths, before accepting a replay.
		function replay() {
			const head = run(["rev-parse", "--verify", ref]);
			if (head === parent) return;
			const candidate = run([
				"log",
				"--first-parent",
				"-1",
				"--fixed-strings",
				`--grep=${trailer}`,
				"--format=%H",
				`${parent}..${head}`,
			]);
			if (
				!candidate ||
				run([
					"show",
					"-s",
					"--format=%P%n%T%n%(trailers:key=Forge-Attempt,valueonly)",
					candidate,
				]) !== [parent, tree, a.attemptId].join("\n")
			)
				throw Error();
			return candidate;
		}
		const prior = replay();
		if (prior) return prior;
		const next = run([
			"commit-tree",
			tree,
			"-p",
			parent,
			"-m",
			`docs(tlc): record ${a.feature}`,
			"-m",
			trailer,
		]);
		try {
			run(["update-ref", "--no-deref", ref, next, parent]);
			return next;
		} catch (error) {
			const existing = replay();
			if (!existing) throw error;
			return existing;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export async function executeTlc(
	a: Attempt,
	h: Host,
	store: Pick<ArtifactService, "put">,
) {
	return publishTlc(a, h, store, await runAgent(a, h));
}

// A failed publication can resume from the same sealed workspace without rerunning the agent.
export async function publishTlc(
	a: Attempt,
	h: Host,
	store: Pick<ArtifactService, "put">,
	result: Outcome,
) {
	const { g, step } = authorize(a, h);
	if (
		!g.publish ||
		result.skill.id !== step.skill ||
		result.skill.sha256 !== a.snapshot.skills[step.id].sha256
	)
		throw Error("PUBLICATION_FAILED");
	const { docs, question } = collect(
		h.work,
		a.feature,
		result,
		g.approval?.sha256,
	);
	const { organizationId, runId, stepId, attemptId } = a;
	async function put({ path, bytes, kind }: Document) {
		const record = await store.put({
			organizationId,
			runId,
			stepId,
			kind,
			key: `tlc/v1/${attemptId}/${path}`,
			bytes,
		});
		if (record.sha256 !== sha(bytes)) throw Error();
		return { path, id: record.id, sha256: record.sha256 };
	}
	try {
		const documents = [];
		for (const doc of docs) documents.push(await put(doc));
		const commitSha = commit(a, h.repo, docs);
		const status = question ? "pending" : "completed";
		const manifest = {
			version: 1,
			attemptId,
			baseSha: a.snapshot.baseSha,
			skill: result.skill,
			contextSha256: result.contextSha256,
			status,
			commitSha,
			documents,
		};
		const record = await put({
			kind: "report",
			path: "manifest.json",
			bytes: Buffer.from(JSON.stringify(manifest)),
		});
		return {
			status,
			question,
			manifestId: record.id,
			commitSha,
		};
	} catch (error) {
		if (error instanceof ArtifactError && error.code === "conflict")
			throw error;
		throw Error("PUBLICATION_FAILED");
	}
}
