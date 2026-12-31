import { afterAll, beforeAll, expect, test } from "bun:test";
import {
	readFileSync,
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
	let container: string;
	const find = (attemptId: string) =>
		run("docker", "ps", "-aq", "--filter", "label=forge.attempt=" + attemptId);
	const commandLog = dir + "/log";
	const originalPath = process.env.PATH;
	const fail = dir + "/fail";
	const sentinel = "FORGE_SENTINEL_34";
	const tokenFile = dir + "/token";
	const manifest = () =>
		readFileSync(
			root + "/audit/" + req.organizationId + "/" + req.attemptId + ".json",
			"utf8",
		);
	const sh = async (cmd: string) =>
		(await p.exec(h, ["sh", "-ec", cmd])).exitCode;
	beforeAll(async () => {
		const cli = Bun.which("docker");
		writeFileSync(
			dir + "/docker",
			`#!/bin/sh
echo docker >> "${commandLog}"
if [ -e "${fail}" ] && [ "$1" = rm ]; then exit 1; fi
exec "${cli}" "$@"`,
			{ mode: 0o700 },
		);
		process.env.PATH = dir + ":" + originalPath;
		process.env.FORGE_RUNNER_TOKEN_FILE = tokenFile;
		process.env.FORGE_SENTINEL = sentinel;
		writeFileSync(tokenFile, sentinel, { mode: 0o600 });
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
echo git >> "${commandLog}"
exec git -c "url.file://${source}.insteadOf=${canonicalUrl}" -c protocol.file.allow=always "$@"`,
			{ mode: 0o700 },
		);
		h = (await p.provision(req)).handle;
		container = find(req.attemptId);
		expect(container).toMatch(/^[a-f0-9]{12}$/);
	}, 30000);
	afterAll(async () => {
		process.env.PATH = originalPath;
		delete process.env.FORGE_SENTINEL;
		delete process.env.FORGE_RUNNER_TOKEN_FILE;
		if (h) await p.destroy(h);
		rmSync(dir, { recursive: true, force: true });
	});
	test("C11 - tenant fence", async () => {
		const before = readFileSync(commandLog, "utf8");
		await expect(p.provision({ ...req, organizationId: id() })).rejects.toThrow(
			"ORGANIZATION_MISMATCH",
		);
		expect(readFileSync(commandLog, "utf8")).toBe(before);
	});
	test("C12 - private checkout", async () => {
		const attemptId = id();
		const [first, second] = await Promise.allSettled([
			p.provision({ ...req, attemptId }),
			p.provision({ ...req, attemptId }),
		]);
		const win = first.status === "fulfilled" ? first : second;
		const lost = first.status === "rejected" ? first : second;
		if (win.status !== "fulfilled" || lost.status !== "rejected")
			throw Error("reservation failed");
		const other = win.value;
		try {
			expect(lost.reason.message).toBe("attempt_exists");
			expect(other.branch).toBe("forge/" + req.stepId + "/" + attemptId);
			expect((await p.checkpoint(other.handle)).branch).toBe(other.branch);
			expect(
				(
					await p.exec(other.handle, [
						"sh",
						"-c",
						"echo " + sentinel + " > /work/other",
					])
				).exitCode,
			).toBe(0);
			expect(await sh("test ! -e /work/other")).toBe(0);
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
		await expect(
			p.provision({ ...req, canonicalUrl: "https://git.example/team/other" }),
		).rejects.toThrow("invalid_origin");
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
		const [info] = JSON.parse(run("docker", "inspect", container));
		expect(info.HostConfig).toMatchObject({
			Privileged: false,
			ReadonlyRootfs: true,
			CapDrop: ["ALL"],
			NetworkMode: "none",
			IpcMode: "none",
			PidMode: "",
			LogConfig: { Type: "none" },
		});
		expect(info.HostConfig.SecurityOpt).toContain("no-new-privileges");
		expect(info.HostConfig.PortBindings ?? {}).toEqual({});
		expect(
			info.Mounts.filter((m: { Type: string }) => m.Type !== "tmpfs"),
		).toEqual([]);
		expect(JSON.stringify(info)).not.toContain(sentinel);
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
				`test ! -e '${dir}/sentinel' && test ! -e '${tokenFile}' && test -z "$FORGE_SENTINEL" && test ! -e /var/run/docker.sock && test ! -e /run/docker.sock && test -z "$TEST_DATABASE_URL$FORGE_RUNNER_TOKEN_FILE"`,
			),
		).toBe(0);
	});
	test("C16 - argv and exclusion", async () => {
		const r = p.exec(h, ["sh", "-c", "sleep 0.2; exit 17"]);
		await expect(p.checkpoint(h)).rejects.toThrow("workspace_busy");
		expect(await r).toEqual({ exitCode: 17 });
		expect(await sh("exit 127")).toBe(127);
		expect(
			await p.exec(h, ["test", "$HOME; false", "=", "$HOME; false"]),
		).toEqual({ exitCode: 0 });
		await expect(p.exec(h, ["missing-program"])).rejects.toThrow("exec_failed");
	});
	test("C17 - detached and dirty", async () => {
		expect(await sh("git checkout --detach && touch new")).toBe(0);
		expect(await p.checkpoint(h)).toMatchObject({ branch: null, dirty: true });
	});
	test("C19 - raw output discarded", async () => {
		expect(manifest()).not.toContain(sentinel);
		expect(await sh("echo FORGE_SENTINEL_34 >&2; exit 17")).toBe(17);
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
	test("C22 - tmpfs returns ENOSPC", async () => {
		expect(
			await sh(`python3 - <<'PY'
import errno,os
with open('/work/budget','wb') as f:
 try:
  os.posix_fallocate(f.fileno(),0,4294967296)
  raise AssertionError()
 except OSError as e:
  assert e.errno==errno.ENOSPC
 finally:
  os.unlink(f.name)
PY`),
		).toBe(0);
	}, 60000);
	test("C23 - deadline kills descendants", async () => {
		const short = new DockerSandboxProvider({ ...options, timeoutMs: 25000 });
		const attemptId = id();
		const { handle } = await short.provision({ ...req, attemptId });
		try {
			await expect(
				short.exec(handle, ["sh", "-c", "sleep 60 & wait"]),
			).rejects.toThrow("sandbox_timeout");
			expect(find(attemptId)).toBe("");
			await expect(short.checkpoint(handle)).rejects.toThrow("sandbox_timeout");
		} finally {
			await short.destroy(handle);
		}
	}, 45000);
	test("C21 - bounded pressure trips CPU, PID and memory controls", async () => {
		// Lower limits only on this disposable sandbox to keep the stress probe small.
		run(
			"docker",
			"update",
			"--cpus=0.25",
			"--pids-limit=32",
			"--memory=192m",
			"--memory-swap=192m",
			container,
		);
		expect(
			await sh(`cd /sys/fs/cgroup
 before=$(awk '/nr_throttled/ {print $2}' cpu.stat)
 python3 -c 'import time; end=time.monotonic()+1; exec("while time.monotonic()<end: pass")'
 test "$(awk '/nr_throttled/ {print $2}' cpu.stat)" -gt "$before"
 python3 - <<'PY'
import errno,subprocess
procs=[]
try:
 for i in range(40): procs.append(subprocess.Popen(['sleep','10']))
 raise AssertionError()
except OSError as e:
 assert e.errno == errno.EAGAIN
finally:
 for p in procs: p.kill(); p.wait()
PY
 test "$(awk '/^max / {print $2}' pids.events)" -gt 0
 python3 -c 'x=bytearray(256*1024*1024)' || true
 test "$(awk '/^oom_kill / {print $2}' memory.events)" -gt 0`),
		).toBe(0);
		expect(await sh("true")).toBe(0);
	}, 30000);
	test("C18 - cleanup and audit", async () => {
		const attemptId = id();
		await expect(
			new DockerSandboxProvider({ ...options, image: "invalid" }).provision({
				...req,
				attemptId,
			}),
		).rejects.toThrow("unsupported_image");
		expect(find(attemptId)).toBe("");
		expect(existsSync(root + "/work/" + attemptId)).toBe(false);
		writeFileSync(fail, "");
		try {
			await expect(p.destroy(h)).rejects.toThrow("cleanup_failed");
			await expect(p.exec(h, ["true"])).rejects.toThrow("invalid_handle");
		} finally {
			rmSync(fail);
		}
		await p.destroy(h);
		await p.destroy(h);
		expect(find(req.attemptId)).toBe("");
		expect(JSON.parse(manifest())).toMatchObject({
			version: 1,
			attemptId: req.attemptId,
			baseSha: req.baseSha,
		});
		expect(existsSync(root + "/work/" + req.attemptId)).toBe(false);
		expect(
			existsSync(
				root + "/audit/" + req.organizationId + "/" + req.attemptId + ".json",
			),
		).toBe(true);
		await expect(p.exec(h, ["true"])).rejects.toThrow("invalid_handle");
	});
}
