import {
	openSync,
	closeSync,
	constants,
	fstatSync,
	readFileSync,
} from "node:fs";
import { isAbsolute } from "node:path";
import { sandboxRequest } from "@forge/contracts";
import { verifyDocker } from "./docker.js";
const uuid = sandboxRequest.shape.runId;

export function config(env: NodeJS.ProcessEnv) {
	const {
		FORGE_API_URL: url,
		FORGE_RUNNER_ID: id,
		FORGE_RUNNER_TOKEN_FILE: file,
		FORGE_SANDBOX_IMAGE: image,
	} = env;
	if (
		!url ||
		!url.startsWith("https://") ||
		new URL(url).origin !== url ||
		!id ||
		!uuid.safeParse(id).success ||
		!image ||
		!/^(?:[a-z0-9][a-z0-9./_-]*@)?sha256:[a-f0-9]{64}$/.test(image) ||
		!file ||
		!isAbsolute(file)
	)
		throw Error();
	const fd = openSync(
		file,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const s = fstatSync(fd);
		if (
			!s.isFile() ||
			s.uid !== process.getuid?.() ||
			s.mode & 0o077 ||
			s.size > 45
		)
			throw Error();
		const token = readFileSync(fd, "utf8").trim();
		if (
			!/^[\w-]{43}$/.test(token) ||
			Buffer.from(token, "base64url").toString("base64url") !== token
		)
			throw Error();
		return { url, id, image, token };
	} finally {
		closeSync(fd);
	}
}
export class Presence {
	private session?: { sessionId: string; organizationId: string };
	private seen = -Infinity;
	private stopped = false;
	private next = 0;
	constructor(
		private readonly settings: ReturnType<typeof config>,
		private readonly request = fetch,
		private readonly now = () => performance.now(),
	) {}
	admit() {
		if (this.stopped || !this.session || this.now() - this.seen >= 45000)
			throw Error("RUNNER_OFFLINE");
		return this.session.organizationId;
	}
	async tick() {
		const { url, id, token } = this.settings;
		const start = this.now();
		if (this.stopped || start < this.next) return;
		this.next = start + 15000;
		const path = this.session ? "heartbeat" : "register";
		try {
			const res = await this.request(url + "/api/v1/runners/" + path, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(5000),
				headers: {
					authorization: "Bearer " + token,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					runnerId: id,
					sessionId: this.session?.sessionId,
				}),
			});
			if (res.status === 401 || res.status === 409) {
				this.stopped = true;
				return res.status === 401 ? "INVALID_RUNNER" : "STALE_SESSION";
			}
			if (res.status === 429) {
				const retry = res.headers.get("Retry-After");
				if (retry) {
					const wait = /^\d+$/.test(retry)
						? Number(retry) * 1000
						: Date.parse(retry) - Date.now();
					if (Number.isFinite(wait))
						this.next = Math.max(this.next, this.now() + wait);
				}
			}
			if (!this.session && res.status === 200) {
				const data = (await res.json()) as Record<string, unknown>;
				if (data.runnerId !== id) throw Error();
				this.session = {
					sessionId: uuid.parse(data.sessionId),
					organizationId: uuid.parse(data.organizationId),
				};
				console.log("RUNNER_REGISTERED");
			} else if (!this.session || res.status !== 204) throw Error();
			this.seen = this.now();
			if (path === "register") this.next = this.seen + 15000;
		} catch {
			console.error("RUNNER_DISCONNECTED");
		}
	}
}
export async function serve() {
	let settings: ReturnType<typeof config>;
	try {
		settings = config(process.env);
	} catch {
		throw Error("RUNNER_CONFIG_INVALID");
	}
	let stop = false;
	process.once("SIGTERM", () => {
		stop = true;
	});
	await verifyDocker(settings.image);
	const presence = new Presence(settings);
	while (!stop) {
		const error = await presence.tick();
		if (error) throw Error(error);
		await Bun.sleep(250);
	}
}
