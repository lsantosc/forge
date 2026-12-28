import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const runner = resolve(
	import.meta.dir,
	import.meta.dir.endsWith("/dist") ? ".." : ".",
);
export const bundled = resolve(runner, "dist/tlc");
export const distribution = resolve(runner, "../../skills");

// Both files contain only ASCII identifiers, versions and digests. A round
// trip must preserve every field, including those JSON.parse would overwrite.
function metadata(path: string) {
	const raw = readFileSync(path, "utf8");
	const value = JSON.parse(raw);
	if (JSON.stringify(value) !== raw.replace(/\s/g, ""))
		throw Error("INVALID_CONTEXT");
	return value;
}

export function releases(dir = distribution) {
	const manifest = metadata(resolve(dir, "manifest.json"));
	const lock = metadata(resolve(dir, "skills.lock"));
	const ids = Object.keys(manifest);
	if (!ids.length || ids.length !== Object.keys(lock).length)
		throw Error("INVALID_CONTEXT");
	return ids.map((id) => {
		const version = manifest[id];
		const pin = lock[id];
		if (
			!/^tlc-[a-z][a-z0-9-]*$/.test(id) ||
			typeof version !== "string" ||
			!/^\d+\.\d+\.\d+$/.test(version) ||
			typeof pin?.commit !== "string" ||
			!/^[a-f0-9]{40}$/.test(pin.commit) ||
			Object.keys(pin).length !== 2 ||
			typeof pin.sha256 !== "string" ||
			!/^[a-f0-9]{64}$/.test(pin.sha256)
		)
			throw Error("INVALID_CONTEXT");
		return {
			id,
			version,
			commit: pin.commit as string,
			sha256: pin.sha256 as string,
		};
	});
}
export const sha = (text: string | Uint8Array) =>
	createHash("sha256").update(text).digest("hex");
export function loadSkills(root = bundled, dir = distribution) {
	try {
		const pins = releases(dir);
		if (
			!lstatSync(root).isDirectory() ||
			readdirSync(root).length !== pins.length
		)
			throw Error();
		return pins.map(({ id, sha256, version: expected }) => {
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
				version !== expected ||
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
