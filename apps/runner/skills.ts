import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compileWorkflow, type WorkflowSnapshot } from "@forge/contracts";

const pins: Record<string, string> = {
	"tlc-discover":
		"145071aed4006b85c4a7976e024cedacc63c9aaf67722a782bcd3cfbf658dbef",
	"tlc-plan":
		"5029b29c76a22dd75a01c21492133bcaea3ce727e6e895beb7ce0850d08bc98a",
	"tlc-implement":
		"d2fec55b670c92e86097e93da65d1eb8fcac82772cec6e34feba1bf1d5b8429b",
};
export const sha = (text: string | Uint8Array) =>
	createHash("sha256").update(text).digest("hex");
const bundled = resolve(
	import.meta.dir,
	import.meta.dir.endsWith("/dist") ? "../../../tlc" : "../../tlc",
);
export function loadSkills(root = bundled) {
	try {
		if (
			!lstatSync(root).isDirectory() ||
			readdirSync(root).length !== Object.keys(pins).length
		)
			throw Error();
		return Object.entries(pins).map(([id, sha256]) => {
			const files = new Map<string, string>();
			function visit(path: string, prefix: string) {
				if (!lstatSync(path).isDirectory()) throw Error();
				for (const entry of readdirSync(path, { withFileTypes: true })) {
					const key = prefix + entry.name;
					const file = `${path}/${entry.name}`;
					if (entry.isDirectory()) visit(file, `${key}/`);
					else if (entry.isFile()) files.set(key, readFileSync(file, "utf8"));
					else throw Error();
				}
			}
			visit(`${root}/${id}`, "");
			const pairs = [...files.entries()]
				.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
				.map(([k, text]) => [k, sha(text)]);
			if (sha(JSON.stringify(pairs)) !== sha256) throw Error();
			const instructions = files.get("SKILL.md") ?? "";
			const version = instructions.match(/^ {2}version: (.+)$/m)?.[1];
			if (
				!version ||
				!instructions.includes(`\nname: ${id}\n`) ||
				!instructions.includes("license: CC-BY-4.0")
			)
				throw Error();
			return { id, version, sha256, files, instructions };
		});
	} catch {
		throw Error("INVALID_CONTEXT");
	}
}

export function compileTlc(
	source: string,
	input: Pick<WorkflowSnapshot, "baseSha" | "policy">,
) {
	return compileWorkflow(source, input, () => {
		const catalog = loadSkills();
		return (id) => catalog.find((skill) => skill.id === id)?.sha256;
	});
}
