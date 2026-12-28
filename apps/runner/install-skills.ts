import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { bundled, loadSkills, releases } from "./catalog.js";

const source = "https://github.com/tech-leads-club/agent-skills.git";

// Read blobs directly. No checkout, project configuration or downloaded scripts.
function download(dir: string) {
	const db = join(dirname(dir), "source.git");
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: db,
			timeout: 90000,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
			},
		});
	mkdirSync(db);
	git("init", "--bare", "--quiet");
	const packages = releases();
	for (const commit of new Set(packages.map((p) => p.commit))) {
		git("fetch", "--no-tags", "--depth=1", source, commit);
	}
	for (const { id, commit } of packages) {
		const tree = `${commit}:packages/skills-catalog/skills/(development)/${id}`;
		const entries = git("ls-tree", "-rz", tree)
			.toString()
			.split("\0")
			.filter(Boolean);
		for (const entry of entries) {
			const match =
				/^100644 blob ([a-f0-9]{40})\t((?:[\w-]+\/)*[\w-]+\.[\w.-]+)$/.exec(
					entry,
				);
			if (!match) throw Error("INVALID_CONTEXT");
			const file = join(dir, id, match[2]);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, git("cat-file", "blob", match[1]), { flag: "wx" });
		}
		writeFileSync(
			join(dir, id, "LICENSE"),
			id +
				" by Tech Leads Club\nhttps://github.com/tech-leads-club\nCC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/\nOriginal instructions, references and scripts distributed unchanged.\n",
			{ flag: "wx" },
		);
	}
}

export function installSkills(dest = bundled, populate = download) {
	try {
		loadSkills(dest);
		return;
	} catch {
		/* cache miss or drift, rebuild from the lock */
	}
	mkdirSync(dirname(dest), { recursive: true });
	const tmp = mkdtempSync(join(dirname(dest), ".tlc-"));
	const stage = join(tmp, "packages");
	try {
		mkdirSync(stage);
		populate(stage);
		loadSkills(stage);
		rmSync(dest, { recursive: true, force: true });
		renameSync(stage, dest);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	try {
		installSkills();
	} catch {
		console.error(
			"TLC installation failed. Check GitHub connectivity, manifest, revisions and package hashes.",
		);
		process.exitCode = 1;
	}
}
