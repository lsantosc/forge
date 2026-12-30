import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const names = ["control-plane", "web", "runner"];
const source = "https://github.com/lsantosc/forge";
const root = resolve(import.meta.dir, "..");
const revision = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root })
	.stdout.toString()
	.trim();
const digest = (index: number) => `sha256:${String(index + 1).repeat(64)}`;
const path = (name: string) => `ghcr.io/lsantosc/forge-${name}`;
const folders: string[] = [];
const read = (file: string) => Bun.file(join(root, file)).text();
const scratch = () => {
	const dir = mkdtempSync(join(tmpdir(), "forge-image-release-"));
	folders.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of folders.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("frozen workspace builds", async () => {
	for (const [directory, target] of [
		["api", "@forge/api"],
		["web", "@forge/web"],
		["runner", "@forge/runner"],
	]) {
		const dockerfile = await read(`apps/${directory}/Dockerfile`);
		expect(dockerfile).toContain("COPY package.json bun.lock nx.json");
		expect(dockerfile).toContain("RUN bun install --frozen-lockfile");
		expect(dockerfile).toMatch(new RegExp(`bun run nx [^\\n]*${target}`));
	}
});

const yaml = createRequire(
	new URL("../packages/contracts/package.json", import.meta.url),
)("yaml");
type Step = {
	uses?: string;
	run?: string;
	if?: string;
	env?: Record<string, string>;
	with?: Record<string, string>;
};
type Job = {
	services?: Record<string, { image: string }>;
	uses?: string;
	with?: Record<string, unknown>;
	steps: Step[];
	needs?: string[];
	if?: string;
	permissions?: Record<string, string>;
};
async function workflow(file = "ci.yml") {
	return yaml.parse(await read(`.github/workflows/${file}`)) as {
		on: { pull_request: unknown; push: { branches: string[] } };
		permissions: Record<string, string>;
		concurrency: { group: string; "cancel-in-progress": boolean };
		jobs: Record<string, Job>;
	};
}

test("workspace gates", async () => {
	const ci = await workflow();
	expect(ci.on).toHaveProperty("pull_request");
	expect(ci.on.push.branches).toEqual(["main"]);
	for (const job of [
		ci.jobs.workspace,
		ci.jobs.database,
		ci.jobs["runner-image"],
		(await workflow("images.yml")).jobs.images,
	]) {
		expect(job.steps[0].with?.ref).toBe("${{ github.sha }}");
	}
	expect(ci.jobs.workspace.steps.map((step) => step.run).join("\n")).toContain(
		"bun run lint",
	);
	expect(ci.jobs.workspace.steps.map((step) => step.run).join("\n")).toContain(
		"tests/lock.test.ts",
	);
	expect(
		ci.jobs.workspace.steps.find((step) =>
			step.run?.includes("ci-workspace.sh"),
		)?.env?.BASE_SHA,
	).toBe("${{ github.event.pull_request.base.sha }}");
	const dir = scratch();
	const git = join(dir, "git");
	await Bun.write(git, '#!/bin/bash\ntest "$HISTORY" = valid\n');
	chmodSync(git, 0o755);
	const bun = join(dir, "bun");
	await Bun.write(
		bun,
		`#!/bin/bash
if [[ "$3" == show ]]; then
  echo '["@forge/web"]'
else
  echo "$*"
fi
`,
	);
	chmodSync(bun, 0o755);
	mkdirSync(join(dir, "apps/web"), { recursive: true });
	for (const [base, history, selection] of [
		["", "valid", "run nx run-many -t build test --output-style=static"],
		[
			revision,
			"missing",
			"run nx run-many -t build test --output-style=static",
		],
		[
			revision,
			"valid",
			`run nx affected --base=${revision} --head=HEAD -t build test --output-style=static`,
		],
	]) {
		const result = run("ci-workspace.sh", [], dir, {
			BASE_SHA: base,
			HISTORY: history,
		});
		expect(result.status, result.output).toBe(0);
		expect(result.output.trim().split("\n").at(-1)).toBe(selection);
		expect(result.output).toContain("playwright install --with-deps chromium");
	}
	expect(ci.jobs.database.services?.postgres.image).toBe("postgres:17");
	expect(
		ci.jobs.database.steps.some((step) =>
			step.run?.includes("bun run test:db"),
		),
	).toBe(true);
	expect(
		ci.jobs["runner-image"].steps.some((step) =>
			step.run?.includes("test-runner-image.sh"),
		),
	).toBe(true);
});

test("workflow gates", async () => {
	const ci = await workflow();
	const { images, publish } = ci.jobs;
	const mainOnly =
		"github.event_name == 'push' && github.ref == 'refs/heads/main' && github.repository == 'lsantosc/forge'";
	expect(ci.permissions).toEqual({ contents: "read" });
	expect(
		Object.keys(ci.jobs).filter(
			(key) => ci.jobs[key].permissions?.packages === "write",
		),
	).toEqual(["publish"]);
	expect(images.permissions).toEqual({ contents: "read" });
	expect(publish.permissions).toEqual({ contents: "read", packages: "write" });
	expect(publish.if).toBe(mainOnly);
	expect(publish.needs).toEqual(["workspace", "runner-image", "database"]);
	expect(images.if).toContain("github.event_name == 'pull_request'");
	expect(images.uses).toBe("./.github/workflows/images.yml");
	expect(images.with).toBeUndefined();
	expect(publish.uses).toBe(images.uses);
	expect(publish.with).toEqual({ publish: true });
	expect(ci.concurrency.group).toContain("github.sha");
	expect(ci.concurrency["cancel-in-progress"]).toBe(false);
	const pipeline = (await workflow("images.yml")).jobs.images;
	const steps = pipeline.steps;
	expect(steps[0].with?.["fetch-depth"]).toBe(
		`\${{ inputs.publish && '0' || '1' }}`,
	);
	const index = (fragment: string) =>
		steps.findIndex((step) => step.run?.includes(fragment));
	const writes = index("image-registry.sh publish");
	const smoke = index("test-images.sh");
	const scan = index("scan-images.sh");
	expect(steps[index("image-registry.sh prepare")].if).toBe(
		`inputs.publish && ${mainOnly}`,
	);
	expect(steps[index("build-images.sh")].if).toBe("!inputs.publish");
	expect(smoke).toBeGreaterThan(index("build-images.sh"));
	expect(smoke).toBeGreaterThan(index("image-registry.sh prepare"));
	expect(scan).toBeGreaterThan(smoke);
	expect(writes).toBeGreaterThan(scan);
	expect(steps[writes].if).toBe(`inputs.publish && ${mainOnly}`);
	expect(steps[writes].env?.GH_TOKEN).toBe("${{ github.token }}");
	expect(
		steps
			.filter((step) => step.uses?.includes("actions/upload-artifact"))
			.map((step) => step.with?.path),
	).toEqual(["image-scan/", "forge-images-${{ github.sha }}.json"]);
	for (const job of [
		ci.jobs.workspace,
		ci.jobs.database,
		ci.jobs["runner-image"],
		pipeline,
	]) {
		for (const step of job.steps) {
			if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
			expect(step).not.toHaveProperty("continue-on-error");
		}
	}
});

async function mock(dir: string, executable: string, code: string) {
	const file = join(dir, executable);
	await Bun.write(file, `#!/usr/bin/env bun\n${code}`);
	chmodSync(file, 0o755);
}
function run(
	file: string,
	args: string[],
	dir: string,
	env: Record<string, string> = {},
) {
	const result = Bun.spawnSync(["bash", join(root, "scripts", file), ...args], {
		cwd: dir,
		env: { ...process.env, ...env, PATH: `${dir}:${process.env.PATH}` },
	});
	return {
		status: result.exitCode,
		output: result.stdout.toString() + result.stderr.toString(),
	};
}

const vuln = (Severity: string, FixedVersion: string) => ({
	VulnerabilityID: `TEST-${Severity}`,
	PkgName: "fixture",
	InstalledVersion: "1",
	Severity,
	FixedVersion,
});
async function scan(findings: unknown, mode = "") {
	const dir = scratch();
	await mock(
		dir,
		"trivy",
		`
    const args = process.argv.slice(2);
    if (args[0] === "--version") console.log("Version: 0.70.0");
    else if (process.env.MODE === "failure") process.exit(13);
    else if (process.env.MODE === "incomplete") await Bun.write(args[args.indexOf("--output")+1], "{}");
    else await Bun.write(args[args.indexOf("--output")+1], JSON.stringify({
      SchemaVersion: 2, Results: [{ Target: "fixture", Vulnerabilities: JSON.parse(process.env.FINDINGS) }],
    }));
  `,
	);
	return run("scan-images.sh", [revision, join(dir, "reports")], dir, {
		FINDINGS: JSON.stringify(findings),
		MODE: mode,
	});
}

test("blocks fixable high and critical", async () => {
	for (const severity of ["HIGH", "CRITICAL"]) {
		const result = await scan([vuln(severity, "2")]);
		expect(result.status, result.output).toBe(1);
		expect(result.output).toContain(`TEST-${severity}`);
		expect(result.output).toContain("HIGH/CRITICAL");
	}
});

test("reports nonblocking findings", async () => {
	const result = await scan([vuln("CRITICAL", ""), vuln("MEDIUM", "2")]);
	expect(result.status, result.output).toBe(0);
	expect(result.output).toContain("TEST-CRITICAL");
	expect(result.output).toContain("TEST-MEDIUM");
});

test("rejects failed scans", async () => {
	for (const mode of ["failure", "incomplete"])
		expect((await scan([], mode)).status).toBe(1);
	for (const invalid of [
		false,
		[{ ...vuln("HIGH", "2"), FixedVersion: false }],
	]) {
		const result = await scan(invalid);
		expect(result.status, result.output).toBe(1);
		expect(result.output).toContain("Relatório Trivy incompleto");
	}
});

async function registry(
	options: {
		existing?: string[];
		mode?: string;
		phase?: "prepare" | "publish";
	} = {},
) {
	const dir = scratch();
	const summary = join(dir, "summary");
	const state = join(dir, "state");
	await Bun.write(state, JSON.stringify(options.existing ?? []));
	await mock(
		dir,
		"git",
		`
    const args = process.argv.slice(2);
    const revision = process.env.REVISION;
    if (args.join(" ") === "rev-parse HEAD") console.log(revision);
    else if (args.join(" ") === "fetch --no-tags origin refs/heads/main") process.exit(0);
    else if (args.join(" ") === "merge-base --is-ancestor " + revision + " FETCH_HEAD") {
      process.exit(process.env.MODE === "stale" ? 1 : 0);
    } else process.exit(2);
  `,
	);
	await mock(
		dir,
		"curl",
		`
    const url = process.argv.at(-1);
    const mode = process.env.MODE;
    if (url.includes("forge-runner") && mode === "preflight-anonymous") console.log("200");
    else console.log(url.includes("forge-control-plane") ? "401" : "403");
  `,
	);
	mkdirSync(join(dir, "scripts"));
	await Bun.write(
		join(dir, "scripts/build-images.sh"),
		'printf "%s\\n" "$2" >>builds',
	);
	for (const executable of ["gh", "docker"])
		await mock(
			dir,
			executable,
			`
    import { appendFileSync } from "node:fs";
    const executable = ${JSON.stringify(executable)};
    const args = process.argv.slice(2);
    const names = ${JSON.stringify(names)};
    const name = names.find((name) => args.some((arg) => arg.includes("forge-" + name)));
    const fromId = names.find((name, index) => args.includes("sha256:" + "abcdef"[index].repeat(64)));
    const index = names.indexOf(name ?? fromId);
    const digest = "sha256:" + String(index + 1).repeat(64);
    const ref = "ghcr.io/lsantosc/forge-" + name;
    const revision = process.env.REVISION;
    const state = JSON.parse(await Bun.file(process.env.STATE).text());
    const existing = state.includes(name);
    const mode = process.env.MODE;
    if (executable === "gh") {
      appendFileSync("metadata", name + "\\n");
      if (args.includes("--slurp")) {
        console.log(JSON.stringify([existing ? [{name:digest,metadata:{container:{tags:[revision]}}}] : []]));
      } else if (
        (name === "web" && mode === "forbidden") ||
        (name === "runner" && mode === "missing")
      ) {
        process.exit(1);
      } else {
        console.log(JSON.stringify({name:"forge-" + name,visibility:
          mode === "public" && name === "web" ? "public" : "private"}));
      }
    } else {
      const [action, arg] = args;
      if (action === "tag") {
        appendFileSync("tags", args.slice(1).join(" ") + "\\n");
        process.exit(0);
      }
      if (action === "login" || action === "pull") {
        if (action === "pull") {
          appendFileSync("pulls", args.at(-1) + "\\n");
          console.log("Digest: " + (name === "web" && mode === "wrong-digest" ? "sha256:" + "f".repeat(64) : digest));
        }
        process.exit(0);
      }
      if (action === "--config") {
        appendFileSync("anonymous-pulls", args.at(-1) + "\\n");
        if (name === "web" && mode === "anonymous-success") process.exit(0);
        console.error(name === "web" && mode === "anonymous-timeout" ? "connection timed out" : "denied");
        process.exit(1);
      }
      if (action === "image" && arg === "inspect") {
        const inspected = args.at(-1);
        const differs = name === "web" && (
          (mode === "different" && inspected.startsWith("ghcr.io/")) ||
          (mode === "pinned-id" && inspected.includes("@"))
        );
        console.log(JSON.stringify([{
          Id:"sha256:" + (differs ? "f" : "abcdef"[index]).repeat(64),
          Os:"linux", Architecture:name === "web" && mode === "platform" ? "arm64" : "amd64",
          Config:{Labels:{"org.opencontainers.image.source":${JSON.stringify(source)}, "org.opencontainers.image.revision":name === "web" && mode === "revision" ? "0".repeat(40) : revision}},
        }]));
      } else if (action === "push") {
        if (name === "web" && mode === "partial") process.exit(1);
        const tags = await Bun.file("tags").text();
        const testedId = "sha256:" + "abcdef"[index].repeat(64);
        if (!tags.split("\\n").includes(testedId + " " + ref + ":" + revision)) process.exit(3);
        appendFileSync("pushes", name + "\\n");
        state.push(name);
        await Bun.write(process.env.STATE, JSON.stringify(state));
        console.log(revision + ": digest: " + digest + " size: 123");
      } else process.exit(2);
    }
  `,
		);
	const result = run(
		"image-registry.sh",
		[options.phase ?? "publish", revision],
		dir,
		{
			GH_TOKEN: "fixture",
			REVISION: revision,
			STATE: state,
			MODE: options.mode ?? "",
			GITHUB_STEP_SUMMARY: summary,
		},
	);
	const readFixture = async (file: string) => {
		const fixture = Bun.file(join(dir, file));
		return (await fixture.exists()) ? await fixture.text() : "";
	};
	return {
		...result,
		manifest: await readFixture(`forge-images-${revision}.json`),
		pushes: (await readFixture("pushes")).trim().split("\n").filter(Boolean),
		pulls: await readFixture("pulls"),
		anonymousPulls: await readFixture("anonymous-pulls"),
		tags: await readFixture("tags"),
		builds: await readFixture("builds"),
		metadata: await readFixture("metadata"),
		summary: await readFixture("summary"),
	};
}

test("publishes tested image identities", async () => {
	const result = await registry();
	expect(result.status, result.output).toBe(0);
	expect(result.pushes, result.output).toEqual(names);
	const expected = Object.fromEntries(
		names.map((name, index) => [
			name,
			{
				tag: `${path(name)}:${revision}`,
				digest: `${path(name)}@${digest(index)}`,
			},
		]),
	);
	expect(JSON.parse(result.manifest)).toEqual({
		revision,
		platform: "linux/amd64",
		images: expected,
	});
	for (const { tag, digest } of Object.values(expected)) {
		expect(result.summary).toContain(`\`${tag}\` → \`${digest}\``);
		expect(result.pulls).toContain(digest);
		expect(result.anonymousPulls).toContain(digest);
	}
});

test("rejects unsafe registry state", async () => {
	for (const mode of [
		"public",
		"forbidden",
		"preflight-anonymous",
		"missing",
		"different",
		"pinned-id",
		"wrong-digest",
		"platform",
		"revision",
	]) {
		const result = await registry({
			mode,
			existing: ["different", "pinned-id", "wrong-digest"].includes(mode)
				? ["web"]
				: [],
		});
		expect(result.status, result.output).toBe(1);
		expect(result.pushes, result.output).toEqual([]);
		expect(result.manifest).toBe("");
		if (mode === "missing")
			expect(result.output).toContain(
				"Pacote forge-runner ausente ou inacessível",
			);
		if (mode === "preflight-anonymous")
			expect(result.output).toContain(
				"acesso anônimo a forge-runner (HTTP 200)",
			);
	}
	for (const mode of ["anonymous-success", "anonymous-timeout"]) {
		const result = await registry({ mode, existing: names });
		expect(result.status, result.output).toBe(1);
		expect(result.pushes).toEqual([]);
		expect(result.manifest).toBe("");
		expect(result.anonymousPulls).toContain(`${path("web")}@${digest(1)}`);
	}
}, 30_000);

test("rejects commits removed from main before registry access", async () => {
	for (const phase of ["prepare", "publish"] as const) {
		const result = await registry({ mode: "stale", phase });
		expect(result.status, result.output).toBe(1);
		expect(result.output).toContain("não pertence à main remota");
		expect(result.metadata).toBe("");
		expect(result.builds).toBe("");
		expect(result.pushes).toEqual([]);
	}
});

test("resumes without overwrites", async () => {
	const existing = ["control-plane", "runner"];
	const prepared = await registry({ existing, phase: "prepare" });
	expect(prepared.status, prepared.output).toBe(0);
	expect(prepared.builds.trim()).toBe("web");
	expect(prepared.pushes).toEqual([]);
	expect(prepared.tags.trim().split("\n")).toEqual([
		`${path("control-plane")}@${digest(0)} forge-control-plane:${revision}`,
		`${path("runner")}@${digest(2)} forge-runner:${revision}`,
	]);
	const result = await registry({ existing });
	expect(result.status, result.output).toBe(0);
	expect(result.pushes, result.output).toEqual(["web"]);
	expect(JSON.parse(result.manifest).images.runner.digest).toBe(
		`${path("runner")}@${digest(2)}`,
	);
}, 30_000);

test("rejects partial publication", async () => {
	const result = await registry({ mode: "partial" });
	expect(result.status, result.output).toBe(1);
	expect(result.pushes, result.output).toEqual(["control-plane"]);
	expect(result.manifest).toBe("");
	expect(result.summary).toBe("");
});

test("documents digest consumption", async () => {
	const runbook = await read("docs/publicacao-imagens.md");
	for (const entry of [
		"scripts/build-images.sh",
		"scripts/test-images.sh",
		"scripts/scan-images.sh",
		"--password-stdin",
		"docker pull",
		"sha256:",
		"Reexecução",
		"Go-live",
	])
		expect(runbook).toContain(entry);
	expect(
		runbook.split("\n").filter((line) => line.startsWith("docker pull ")),
	).toEqual([
		`docker pull "$(jq -er '.images["control-plane"].digest' "$manifest")"`,
		`docker pull "$(jq -er '.images.web.digest' "$manifest")"`,
		`docker pull "$(jq -er '.images.runner.digest' "$manifest")"`,
	]);
	expect(await read("README.md")).toContain("docs/publicacao-imagens.md");
});
