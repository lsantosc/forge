import { test, expect } from "bun:test";
import { config, Presence } from "./remote.js";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

const settings = {
	id: crypto.randomUUID(),
	url: "https://forge.example",
	token: randomBytes(32).toString("base64url"),
	image: "sha256:" + "a".repeat(64),
};
const session = {
	runnerId: settings.id,
	organizationId: crypto.randomUUID(),
	sessionId: crypto.randomUUID(),
};
function setup() {
	let now = 0;
	const calls: Request[] = [];
	let status = 204;
	const request = async (url: string, init: RequestInit) => {
		calls.push(new Request(url, init));
		return calls.length === 1
			? Response.json(session)
			: new Response(null, { status });
	};
	const client = new Presence(
		settings,
		request as unknown as typeof fetch,
		() => now,
	);
	return {
		calls,
		client,
		tick: (t: number, s = 204) => {
			now = t;
			status = s;
			return client.tick();
		},
	};
}
test("C2 - private token and strict configuration", () => {
	const dir = mkdtempSync(tmpdir() + "/remote-");
	try {
		const file = dir + "/key";
		writeFileSync(file, settings.token, { mode: 0o600 });
		const env = {
			FORGE_RUNNER_TOKEN_FILE: file,
			FORGE_RUNNER_ID: settings.id,
			FORGE_API_URL: settings.url,
			FORGE_SANDBOX_IMAGE: settings.image,
		};
		expect(config(env)).toEqual(settings);
		for (const url of ["http://host", "https://u:p@host", "https://host/path"])
			expect(() => config({ ...env, FORGE_API_URL: url })).toThrow();
		chmodSync(file, 0o644);
		expect(() => config(env)).toThrow();
	} finally {
		rmSync(dir, { recursive: true });
	}
});
test("C3 - HTTPS registration refuses redirects", async () => {
	const { calls, tick } = setup();
	await tick(0);
	expect(calls[0].url).toBe(settings.url + "/api/v1/runners/register");
	expect(calls[0].redirect).toBe("error");
	expect(calls[0].headers.get("authorization")).toBe(
		"Bearer " + settings.token,
	);
	expect(await calls[0].json()).toEqual({ runnerId: settings.id });
});
test("C9 - permanent errors stop admission", async () => {
	for (const code of [401, 409]) {
		const { client, tick, calls } = setup();
		await tick(0);
		expect(await tick(15000, code)).toBe(
			code === 401 ? "INVALID_RUNNER" : "STALE_SESSION",
		);
		expect(() => client.admit()).toThrow("RUNNER_OFFLINE");
		await tick(30000);
		expect(calls.length).toBe(2);
	}
});
test("C24 - pulse schedule", async () => {
	const { calls, tick } = setup();
	await tick(0);
	await tick(14999);
	expect(calls.length).toBe(1);
	await Promise.all([tick(15000), tick(15000)]);
	expect(calls.length).toBe(2);
	expect(calls[1].url).toEndWith("/heartbeat");
	expect(await calls[1].json()).toEqual({
		runnerId: settings.id,
		sessionId: session.sessionId,
	});
});
test("C25 - offline threshold and recovery", async () => {
	const { client, tick } = setup();
	expect(() => client.admit()).toThrow("RUNNER_OFFLINE");
	await tick(0);
	await tick(15000, 503);
	await tick(30000, 503);
	await tick(44999);
	expect(client.admit()).toBe(session.organizationId);
	await tick(45000, 503);
	expect(() => client.admit()).toThrow("RUNNER_OFFLINE");
	await tick(60000);
	expect(client.admit()).toBe(session.organizationId);
});
