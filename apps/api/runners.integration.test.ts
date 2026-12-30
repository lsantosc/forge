import { beforeAll, afterAll, test, expect } from "bun:test";
import { SQL } from "bun";
import { randomBytes, createHash } from "node:crypto";
import { createApi } from "./server.js";

const url = process.env.TEST_DATABASE_URL ?? "";
if (
	!/^forge_test_[a-f0-9]{32}$/.test(process.env.FORGE_TEST_DB ?? "") ||
	new URL(url).pathname !== "/" + process.env.FORGE_TEST_DB
)
	throw Error("Use bun run test:db");
const db = new SQL(url),
	runnerId = crypto.randomUUID(),
	organizationId = crypto.randomUUID();
const token = randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(token).digest("hex");
let api: Awaited<ReturnType<typeof createApi>>, base: string;
beforeAll(async () => {
	await db`insert into forge.organizations(id,slug) values(${organizationId},${organizationId})`;
	await db`insert into forge.runners(id,organization_id,token_sha256) values(${runnerId},${organizationId},decode(${hash},'hex'))`;
	api = await createApi({
		DATABASE_URL: url,
		BETTER_AUTH_SECRET: crypto.randomUUID(),
		BETTER_AUTH_URL: "https://example.org",
	});
	await api.app.listen(0, "127.0.0.1");
	base = await api.app.getUrl();
});
afterAll(async () => {
	await api?.close();
	await db.close();
});
function post(path: string, data: object = { runnerId }, key = token) {
	return fetch(base + "/api/v1/runners/" + path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: key ? "Bearer " + key : "",
			cookie: "admin=true",
		},
		body: JSON.stringify(data),
	});
}
async function register() {
	const r = await post("register");
	expect(r.status).toBe(200);
	return (await r.json()) as {
		sessionId: string;
		organizationId: string;
		runnerId: string;
	};
}
const pulse = (sessionId: string) => post("heartbeat", { runnerId, sessionId });
const row = async () =>
	(
		await db`select session_id,last_seen_at::text as seen from forge.runners where id=${runnerId}`
	)[0];
const clock = async () =>
	(await db`select clock_timestamp()::text as now`)[0].now;
async function checkTime(before: string, session: string) {
	const record = await row();
	expect(record.session_id).toBe(session);
	const [result] =
		await db`select ${record.seen}::timestamptz between ${before}::timestamptz and clock_timestamp() as valid`;
	expect(result.valid).toBe(true);
}
const presence = async () =>
	(await db`select online from forge.runner_presence where id=${runnerId}`)[0]
		.online;
test("C8 - heartbeat requires current registration", async () => {
	expect((await pulse(crypto.randomUUID())).status).toBe(409);
	const a = await register();
	await db`update forge.runners set last_seen_at=now()-interval '45 seconds' where id=${runnerId}`;
	expect(await presence()).toBe(false);
	const before = await clock();
	expect((await pulse(a.sessionId)).status).toBe(204);
	await checkTime(before, a.sessionId);
	expect(await presence()).toBe(true);
});
test("C4 - replacement fences old session", async () => {
	const before = await clock();
	const a = await register(),
		b = await register();
	expect(a.sessionId).not.toBe(b.sessionId);
	await checkTime(before, b.sessionId);
	const snapshot = await row();
	const r = await pulse(a.sessionId);
	expect(r.status).toBe(409);
	expect(await r.json()).toMatchObject({ code: "STALE_SESSION" });
	expect(await row()).toEqual(snapshot);
	expect((await pulse(b.sessionId)).status).toBe(204);
});
test("C10 - organization from database", async () => {
	expect(await register()).toMatchObject({ organizationId, runnerId });
	expect(
		(await post("register", { runnerId, organizationId: crypto.randomUUID() }))
			.status,
	).toBe(400);
});
test("C6 - strict requests", async () => {
	const { sessionId } = await register();
	const snapshot = await row();
	for (const path of ["register", "heartbeat"]) {
		const valid = path === "register" ? { runnerId } : { runnerId, sessionId };
		for (const data of [
			{ ...valid, runnerId: "bad" },
			{ ...valid, timestamp: 1 },
			...(path === "heartbeat"
				? [{ runnerId }, { runnerId, sessionId: "bad" }]
				: []),
		]) {
			const r = await post(path, data);
			expect(r.status).toBe(400);
			expect(await r.json()).toMatchObject({ code: "INVALID_REQUEST" });
			expect(await row()).toEqual(snapshot);
		}
	}
});
test("C5 - bearer and revocation", async () => {
	const { sessionId } = await register();
	const other = randomBytes(32).toString("base64url");
	const otherHash = createHash("sha256").update(other).digest("hex");
	await db`insert into forge.runners(organization_id,token_sha256) values(${organizationId},decode(${otherHash},'hex'))`;
	for (const key of ["", other, randomBytes(32).toString("base64url"), token]) {
		if (key === token)
			await db`update forge.runners set revoked_at=now() where id=${runnerId}`;
		const snapshot = await row();
		for (const path of ["register", "heartbeat"]) {
			const r = await post(
				path,
				path === "register" ? { runnerId } : { runnerId, sessionId },
				key,
			);
			expect(await row()).toEqual(snapshot);
			expect(r.status).toBe(401);
			expect(await r.json()).toMatchObject({ code: "INVALID_RUNNER" });
		}
	}
	expect(await presence()).toBe(false);
	const replacement = randomBytes(32).toString("base64url");
	const replacementHash = createHash("sha256")
		.update(replacement)
		.digest("hex");
	await db`update forge.runners set revoked_at=null,token_sha256=decode(${replacementHash},'hex') where id=${runnerId}`;
	expect(
		(await post("heartbeat", { runnerId, sessionId }, replacement)).status,
	).toBe(409);
	expect((await post("register", { runnerId }, replacement)).status).toBe(200);
	expect((await post("register")).status).toBe(401);
});
test("C7 - storage unavailable", async () => {
	await db`alter table forge.runners rename to runners_offline`;
	try {
		for (const path of ["register", "heartbeat"]) {
			const r = await post(
				path,
				path === "register"
					? { runnerId }
					: { runnerId, sessionId: crypto.randomUUID() },
			);
			expect(r.status).toBe(503);
			expect(await r.json()).toMatchObject({ code: "RUNNER_UNAVAILABLE" });
		}
	} finally {
		await db`alter table forge.runners_offline rename to runners`;
	}
});
