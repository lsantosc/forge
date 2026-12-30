import type {
	SandboxHandle,
	SandboxProvider,
	SandboxRequest,
} from "@forge/contracts";
import { spawn } from "node:child_process";
import { LocalSandboxProvider } from "./sandbox.js";
import type { Presence } from "./remote.js";

const limits = [
	"--platform",
	"linux/amd64",
	"--pull=never",
	"--network=none",
	"--read-only",
	"--cap-drop=ALL",
	"--security-opt=no-new-privileges",
	"--user=10001:10001",
	"--log-driver=none",
	"--cpus=2",
	"--memory=8g",
	"--memory-swap=8g",
	"--pids-limit=512",
	"--ipc=none",
	"--cgroupns=private",
	"--tmpfs",
	"/work:rw,exec,nosuid,nodev,size=4g,uid=10001,gid=10001,mode=0700",
	"-e",
	"HOME=/work",
	"-e",
	"TMPDIR=/work",
	"--entrypoint=/bin/sh",
];
const check = `set -eu
cd /sys/fs/cgroup
test "$(cat memory.max)" = 8589934592
test "$(cat memory.swap.max)" = 0
test "$(cat pids.max)" = 512
set -- $(cat cpu.max)
test "$1" = "$((2*$2))"
test "$(stat -f -c '%b' /work)" = 1048576
test "$(stat -f -c '%S' /work)" = 4096
test "$(id -u):$(id -g)" = 10001:10001
grep -Eq '^Seccomp:[[:space:]]+2$' /proc/self/status
grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status
test ! -S /var/run/docker.sock`;

async function docker(
	args: string[],
	options: { capture?: boolean; source?: string; signal?: AbortSignal } = {},
) {
	const { capture, source, signal } = options;
	const proc = spawn("docker", args, {
		signal,
		stdio: [source ? "pipe" : "ignore", capture ? "pipe" : "ignore", "ignore"],
	});
	let output = "";
	proc.stdout?.setEncoding("utf8");
	proc.stdout?.on("data", (data: string) => {
		if (output.length < 65536) output += data;
	});
	const done = new Promise<number>((ok, fail) => {
		proc.on("error", () => fail(Error("docker_failed")));
		proc.on("close", (code) => ok(code ?? 125));
	});
	if (source) {
		const tar = spawn("tar", ["-C", source, "-cf", "-", "."], {
			signal,
			stdio: ["ignore", "pipe", "ignore"],
			env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" },
		});
		proc.stdin?.on("error", () => tar.kill());
		tar.stdout.pipe(proc.stdin!);
		const [code, packed] = await Promise.all([
			done,
			new Promise<boolean>((resolve) => {
				tar.on("error", () => resolve(false));
				tar.on("close", (n) => resolve(n === 0));
			}),
		]);
		if (!packed || code) throw Error("transfer_failed");
	}
	return { code: await done, output: output.trimEnd() };
}
async function verifyImage(image: string) {
	if (!/^(?:[a-z0-9][a-z0-9./_-]*@)?sha256:[a-f0-9]{64}$/.test(image))
		throw Error("unsupported_image");
	const meta = await docker(
		[
			"image",
			"inspect",
			"--format",
			"{{.Os}}/{{.Architecture}} {{len .Config.Volumes}}",
			image,
		],
		{ capture: true },
	);
	if (meta.output !== "linux/amd64 0" || meta.code)
		throw Error("unsupported_image");
}
export async function verifyDocker(image: string) {
	await verifyImage(image);
	const result = await docker(["run", "--rm", ...limits, image, "-ec", check]);
	if (result.code) throw Error("unsupported_limits");
}
type Options = {
	image: string;
	root: string;
	origins: readonly string[];
	presence: Pick<Presence, "admit">;
	gitPath?: string;
	timeoutMs?: number;
};
type Attempt = {
	name: string;
	baseSha: string;
	controller: AbortController;
	timer: ReturnType<typeof setTimeout>;
	busy: boolean;
	removed: boolean;
	closing?: boolean;
	cleanup?: Promise<void>;
};
export class DockerSandboxProvider implements SandboxProvider {
	private readonly attempts = new WeakMap<SandboxHandle, Attempt>();
	constructor(private readonly options: Options) {}
	async provision(input: SandboxRequest) {
		input = { ...input };
		const o = this.options;
		if (o.presence.admit() !== input.organizationId)
			throw Error("ORGANIZATION_MISMATCH");
		const controller = new AbortController();
		const timeout = Math.min(o.timeoutMs ?? 1800000, 1800000);

		const local = new LocalSandboxProvider({
			root: o.root,
			origins: o.origins,
			gitPath: o.gitPath,
			trusted: true,
			signal: controller.signal,
		});
		const timer = setTimeout(() => controller.abort(), timeout);
		let clone: Awaited<ReturnType<typeof local.provision>> | undefined;
		const name = "forge-" + crypto.randomUUID();
		const a: Attempt = {
			name,
			controller,
			timer,
			baseSha: input.baseSha,
			busy: false,
			removed: false,
		};
		const handle = Object.freeze({}) as SandboxHandle;
		this.attempts.set(handle, a);
		let started = false;
		try {
			try {
				clone = await local.provision(input);
				await verifyImage(o.image);
				if (controller.signal.aborted) throw Error();
				started = true;
				const launch = await docker([
					"run",
					"-d",
					"--label",
					"forge.attempt=" + input.attemptId,
					"--name",
					name,
					...limits,
					o.image,
					"-ec",
					"exec sleep " + Math.ceil(timeout / 1000),
				]);
				if (launch.code) throw Error("provision_failed");
				controller.signal.addEventListener(
					"abort",
					() =>
						void this.remove(a).catch(() => console.error("cleanup_failed")),
					{ once: true },
				);
				controller.signal.throwIfAborted();
				await docker(
					[
						"exec",
						"-i",
						name,
						"sh",
						"-ec",
						check +
							"\nmkdir /work/repo && tar --no-same-owner -xf - -C /work/repo",
					],
					{
						source: o.root + "/work/" + input.attemptId + "/checkout",
						signal: controller.signal,
					},
				);
			} finally {
				if (clone) await local.destroy(clone.handle);
			}
			controller.signal.throwIfAborted();
			return { handle, branch: clone.branch, baseSha: clone.baseSha };
		} catch (e) {
			clearTimeout(timer);
			if (started)
				await this.remove(a).catch(() => {
					throw Object.assign(Error("cleanup_failed"), { handle });
				});
			if (controller.signal.aborted) throw Error("sandbox_timeout");
			throw e;
		}
	}
	private async use<T>(handle: SandboxHandle, fn: (a: Attempt) => Promise<T>) {
		const a = this.attempts.get(handle);
		if (a?.controller.signal.aborted) throw Error("sandbox_timeout");
		if (!a || a.closing) throw Error("invalid_handle");
		if (a.busy) throw Error("workspace_busy");
		a.busy = true;
		try {
			const value = await fn(a);
			if (a.controller.signal.aborted) throw Error("sandbox_timeout");
			return value;
		} catch (error) {
			if (a.controller.signal.aborted) {
				await this.remove(a);
				throw Error("sandbox_timeout");
			}
			throw error;
		} finally {
			a.busy = false;
		}
	}
	exec(handle: SandboxHandle, argv: readonly string[]) {
		return this.use(handle, async (a) => {
			if (
				!Array.isArray(argv) ||
				!argv.length ||
				argv.some((v) => typeof v !== "string" || v.includes("\0"))
			)
				throw Error("exec_failed");
			// Preserve even exit codes 125–127, which Docker also uses for launch failures.
			const { code, output } = await docker(
				[
					"exec",
					"-w",
					"/work/repo",
					a.name,
					"/usr/bin/python3",
					"-I",
					"-c",
					"import subprocess,sys; print(subprocess.run(sys.argv[1:],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode)",
					...argv,
				],
				{ capture: true },
			);
			if (code || !/^\d{1,3}$/.test(output) || Number(output) > 255)
				throw Error("exec_failed");
			return { exitCode: Number(output) };
		});
	}
	checkpoint(handle: SandboxHandle) {
		return this.use(handle, async (a) => {
			const git = async (...args: string[]) => {
				const r = await docker(
					["exec", "-w", "/work/repo", a.name, "git", ...args],
					{ capture: true },
				);
				if (r.code) throw Error("checkpoint_failed");
				return r.output;
			};
			const headSha = await git("rev-parse", "--verify", "HEAD");
			if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(headSha))
				throw Error("checkpoint_failed");
			return {
				baseSha: a.baseSha,
				headSha,
				branch: (await git("branch", "--show-current")) || null,
				dirty: !!(await git("status", "--porcelain")),
			};
		});
	}
	private async remove(a: Attempt) {
		if (a.removed) return;
		a.closing = true;
		if (a.cleanup) return a.cleanup;
		a.cleanup = (async () => {
			const r = await docker(["rm", "-f", "-v", a.name]);
			if (r.code) {
				const list = await docker(
					["ps", "-aq", "--filter", "name=^/" + a.name + "$"],
					{ capture: true },
				);
				if (list.code || list.output) throw Error("cleanup_failed");
			}
			clearTimeout(a.timer);
			a.removed = true;
		})();
		try {
			await a.cleanup;
		} catch {
			a.cleanup = undefined;
			throw Error("cleanup_failed");
		}
	}
	async destroy(handle: SandboxHandle) {
		const a = this.attempts.get(handle);
		if (!a) throw Error("invalid_handle");
		if (a.busy) throw Error("workspace_busy");
		await this.remove(a);
	}
}
