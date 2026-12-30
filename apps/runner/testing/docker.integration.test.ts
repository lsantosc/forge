import { afterAll, beforeAll, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { DockerSandboxProvider } from "../docker.js";
import type { SandboxHandle } from "@forge/contracts";

if (process.env.FORGE_TEST_IMAGE) {
	const image = process.env.FORGE_TEST_IMAGE;
	const dir = realpathSync(mkdtempSync(tmpdir() + "/forge-docker-"));
	const root = dir + "/root",
		source = dir + "/source",
		gitPath = dir + "/git";
	function run(...cmd: string[]) {
		const r = Bun.spawnSync(cmd, { cwd: dir });
		if (r.exitCode) throw Error(r.stderr.toString());
		return r.stdout.toString().trim();
	}
	const id = () => crypto.randomUUID();
	const canonicalUrl = "https://git.example/team/repo";
	const req = {
		organizationId: id(),
		attemptId: id(),
		repositoryId: id(),
		runId: id(),
		stepId: id(),
		canonicalUrl,
		baseSha: "",
	};
	const options = {
		root,
		gitPath,
		image,
		origins: [canonicalUrl],
		presence: { admit: () => req.organizationId },
	};
	const p = new DockerSandboxProvider(options);
	let h: SandboxHandle;
	const sh = async (cmd: string) =>
		(await p.exec(h, ["sh", "-ec", cmd])).exitCode;
	beforeAll(async () => {
		run("git", "init", "-b", "main", source);
		run(
			"git",
			"-C",
			source,
			"-c",
			"user.name=test",
			"-c",
			"user.email=test@example.org",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			"init",
		);
		req.baseSha = run("git", "-C", source, "rev-parse", "HEAD");
		writeFileSync(
			gitPath,
			`#!/bin/sh
exec git -c "url.file://${source}.insteadOf=${canonicalUrl}" -c protocol.file.allow=always "$@"`,
			{ mode: 0o700 },
		);
		h = (await p.provision(req)).handle;
	}, 30000);
	afterAll(async () => {
		if (h) await p.destroy(h);
		rmSync(dir, { recursive: true, force: true });
	});
	test("C11 - tenant fence", async () => {
		await expect(p.provision({ ...req, organizationId: id() })).rejects.toThrow(
			"ORGANIZATION_MISMATCH",
		);
	});
	test("C12 - private checkout", async () => {
		const other = await p.provision({ ...req, attemptId: id() });
		try {
			expect(await p.checkpoint(h)).toEqual({
				headSha: req.baseSha,
				baseSha: req.baseSha,
				dirty: false,
				branch: "forge/" + req.stepId + "/" + req.attemptId,
			});
			expect(
				await sh(
					"touch private && git add private && git -c user.name=test -c user.email=a@b commit -m test",
				),
			).toBe(0);
			expect(await p.checkpoint(other.handle)).toMatchObject({
				headSha: req.baseSha,
				dirty: false,
			});
		} finally {
			await p.destroy(other.handle);
		}
	});
	test("C13 - clone guards", async () => {
		await expect(p.provision(req)).rejects.toThrow("attempt_exists");
		await expect(p.provision({ ...req, mode: "worktree" })).rejects.toThrow(
			"worktree_disabled",
		);
		await expect(
			p.provision({
				...req,
				canonicalUrl: "https://a:b@git.example/team/repo",
			}),
		).rejects.toThrow("invalid_origin");
		await expect(
			p.provision({ ...req, attemptId: id(), baseSha: "a".repeat(40) }),
		).rejects.toThrow("invalid_base");
	});
	test("C14 - effective containment", async () => {
		expect(
			await sh(`test "$(id -u):$(id -g)" = 10001:10001
 grep -Eq '^CapEff:[[:space:]]+0+$' /proc/self/status
 grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status
 grep -Eq '^Seccomp:[[:space:]]+2$' /proc/self/status
 test ! -w /tmp`),
		).toBe(0);
	});
	test("C15 - no host mounts or credentials", async () => {
		writeFileSync(dir + "/sentinel", "private");
		expect(
			await sh(
				`test ! -e '${dir}/sentinel' && test ! -e /var/run/docker.sock && test ! -e /run/docker.sock && test -z "$TEST_DATABASE_URL$FORGE_RUNNER_TOKEN_FILE"`,
			),
		).toBe(0);
	});
	test("C16 - argv and exclusion", async () => {
		const r = p.exec(h, ["sh", "-c", "sleep 0.2; exit 17"]);
		await expect(p.checkpoint(h)).rejects.toThrow("workspace_busy");
		expect(await r).toEqual({ exitCode: 17 });
		expect(await sh("exit 127")).toBe(127);
		await expect(p.exec(h, ["missing-program"])).rejects.toThrow("exec_failed");
	});
	test("C17 - detached and dirty", async () => {
		expect(await sh("git checkout --detach && touch new")).toBe(0);
		expect(await p.checkpoint(h)).toMatchObject({ branch: null, dirty: true });
	});
	test("C19 - raw output discarded", async () => {
		expect(await sh("echo FORGE_SENTINEL_34; echo FORGE_SENTINEL_34 >&2")).toBe(
			0,
		);
	});
	test("C20 - no external network", async () => {
		expect(
			await sh(`test "$(ls /sys/class/net)" = lo
 python3 - <<'PY'
import socket
for host in ['169.254.169.254','172.17.0.1','172.17.0.2','1.1.1.1','example.org']:
 try: socket.create_connection((host,443),0.25)
 except OSError: continue
 raise AssertionError(host)
PY`),
		).toBe(0);
	});
	test("C21 - cgroup budgets", async () => {
		expect(
			await sh(`cd /sys/fs/cgroup
 test "$(cat memory.max)" = 8589934592
 test "$(cat memory.swap.max)" = 0
 test "$(cat pids.max)" = 512
 set -- $(cat cpu.max)
 test "$1" = "$((2*$2))"`),
		).toBe(0);
	});
	test("C22 - tmpfs budget", async () => {
		expect(
			await sh(`test "$(stat -f -c %T /work)" = tmpfs
 test "$(df -B1 --output=size /work | tail -1 | tr -d ' ')" = 4294967296`),
		).toBe(0);
	});
	test("C23 - deadline kills descendants", async () => {
		const short = new DockerSandboxProvider({ ...options, timeoutMs: 25000 });
		const { handle } = await short.provision({ ...req, attemptId: id() });
		try {
			await expect(
				short.exec(handle, ["sh", "-c", "sleep 60 & wait"]),
			).rejects.toThrow("sandbox_timeout");
			await expect(short.checkpoint(handle)).rejects.toThrow("sandbox_timeout");
		} finally {
			await short.destroy(handle);
		}
	}, 45000);
	test("C18 - cleanup and audit", async () => {
		await p.destroy(h);
		await p.destroy(h);
		expect(existsSync(root + "/work/" + req.attemptId)).toBe(false);
		expect(
			existsSync(
				root + "/audit/" + req.organizationId + "/" + req.attemptId + ".json",
			),
		).toBe(true);
		await expect(p.exec(h, ["true"])).rejects.toThrow("invalid_handle");
	});
}
