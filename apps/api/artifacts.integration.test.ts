import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { SQL } from "bun";
import { ArtifactService, type ArtifactObjects } from "@forge/artifacts";
import { createApi } from "./server.js";

const url = process.env.TEST_DATABASE_URL ?? "";
const databaseName = process.env.FORGE_TEST_DB ?? "";
if (
	!/^forge_test_[a-f0-9]{32}$/.test(databaseName) ||
	new URL(url).pathname !== `/${databaseName}`
)
	throw Error("Use bun run test:db");
const db = new SQL(url);
const origin = "https://artifacts.example.org";
const organizationSlug = `artifact-api-${crypto.randomUUID().slice(0, 8)}`;
const env = {
	...process.env,
	DATABASE_URL: url,
	BETTER_AUTH_URL: origin,
	BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
};

class Objects implements ArtifactObjects {
	values = new Map<string, Uint8Array>();
	failChecksum = false;
	async putIfAbsent(key: string, bytes: Uint8Array) {
		this.values.set(key, bytes);
		return true;
	}
	async checksum(key: string) {
		if (this.failChecksum) throw Error("private storage failure");
		const bytes = this.values.get(key);
		return bytes
			? new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
			: null;
	}
	async delete(key: string) {
		this.values.delete(key);
	}
	async signedGet(key: string, ttl: number) {
		return `https://private.invalid/${key}?signature=never-log-this&expires=${ttl}`;
	}
}

let api: Awaited<ReturnType<typeof createApi>>;
let base: string;
let cookie = "";
let organizationId: string;
let foreignOrganizationId: string;
let runId: string;
let stepId: string;
let foreignStepId: string;
const objects = new Objects();
const request = (id: string, session = cookie) =>
	fetch(`${base}/api/organizations/${organizationSlug}/artifacts/${id}`, {
		headers: session ? { cookie: session } : {},
	});

beforeAll(async () => {
	organizationId = crypto.randomUUID();
	foreignOrganizationId = crypto.randomUUID();
	const projectId = crypto.randomUUID();
	const repositoryId = crypto.randomUUID();
	const taskId = crypto.randomUUID();
	const foreignProjectId = crypto.randomUUID();
	const foreignRepositoryId = crypto.randomUUID();
	const foreignTaskId = crypto.randomUUID();
	const foreignRunId = crypto.randomUUID();
	foreignStepId = crypto.randomUUID();
	runId = crypto.randomUUID();
	stepId = crypto.randomUUID();
	await db`insert into forge.organizations(id,slug) values (${organizationId},${organizationSlug}),(${foreignOrganizationId},${`${organizationSlug}-other`})`;
	await db`insert into forge.projects(id,organization_id,slug) values (${projectId},${organizationId},'app')`;
	await db`insert into forge.repositories(id,organization_id,canonical_url) values (${repositoryId},${organizationId},'https://git.example/artifact-api/repo')`;
	await db`insert into forge.project_repositories(organization_id,project_id,repository_id) values (${organizationId},${projectId},${repositoryId})`;
	await db`insert into forge.tasks(id,organization_id,project_id,key) values (${taskId},${organizationId},${projectId},'LSAC-36')`;
	await db`insert into forge.runs(id,organization_id,project_id,task_id,repository_id) values (${runId},${organizationId},${projectId},${taskId},${repositoryId})`;
	await db`insert into forge.steps(id,organization_id,run_id,position) values (${stepId},${organizationId},${runId},0)`;
	await db`insert into forge.projects(id,organization_id,slug) values (${foreignProjectId},${foreignOrganizationId},'app')`;
	await db`insert into forge.repositories(id,organization_id,canonical_url) values (${foreignRepositoryId},${foreignOrganizationId},'https://git.example/artifact-api/foreign')`;
	await db`insert into forge.project_repositories(organization_id,project_id,repository_id) values (${foreignOrganizationId},${foreignProjectId},${foreignRepositoryId})`;
	await db`insert into forge.tasks(id,organization_id,project_id,key) values (${foreignTaskId},${foreignOrganizationId},${foreignProjectId},'LSAC-36')`;
	await db`insert into forge.runs(id,organization_id,project_id,task_id,repository_id) values (${foreignRunId},${foreignOrganizationId},${foreignProjectId},${foreignTaskId},${foreignRepositoryId})`;
	await db`insert into forge.steps(id,organization_id,run_id,position) values (${foreignStepId},${foreignOrganizationId},${foreignRunId},0)`;
	const credentials = {
		email: `reader-${crypto.randomUUID()}@example.org`,
		password: crypto.randomUUID(),
		name: "Reader",
		organizationSlug,
		role: "reader",
	};
	const provision = Bun.spawnSync(
		[process.execPath, `${import.meta.dir}/dist/provision.js`],
		{
			env,
			stdin: Buffer.from(JSON.stringify(credentials)),
		},
	);
	expect(provision.exitCode).toBe(0);
	api = await createApi(env, objects);
	await api.app.listen(0, "127.0.0.1");
	base = await api.app.getUrl();
	const login = await fetch(`${base}/api/auth/sign-in/email`, {
		method: "POST",
		headers: { origin, "content-type": "application/json" },
		body: JSON.stringify({
			email: credentials.email,
			password: credentials.password,
		}),
	});
	expect(login.status).toBe(200);
	cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
}, 30_000);

afterAll(async () => {
	await api?.close();
	await db.close();
});

test("LSAC36 C9 passed", async () => {
	const pendingId = crypto.randomUUID();
	const foreignId = crypto.randomUUID();
	await db`insert into forge.artifacts(id,organization_id,step_id,kind,key,sha256,size,status,object_key,expires_at) values (${pendingId},${organizationId},${stepId},'log','pending',${"a".repeat(64)},1,'pending','pending-object',now()+interval '1 day'),(${foreignId},${foreignOrganizationId},${foreignStepId},'log','foreign',${"b".repeat(64)},1,'ready','foreign-object',now()+interval '1 day')`;
	expect((await request(pendingId, "")).status).toBe(401);
	expect((await request(pendingId)).status).toBe(404);
	expect((await request(foreignId)).status).toBe(404);
});

test("LSAC36 C10 passed", async () => {
	const service = new ArtifactService(
		(await import("drizzle-orm/bun-sql")).drizzle(db),
		objects,
	);
	const result = await service.put({
		organizationId,
		runId,
		stepId,
		kind: "report",
		key: "authorized",
		bytes: Buffer.from("report"),
	});
	const response = await request(result.id);
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body.url).toContain("expires=300");
	expect(body).toMatchObject({
		kind: "report",
		sha256: result.sha256,
		size: 6,
	});
	expect(Object.keys(body).sort()).toEqual([
		"expiresAt",
		"kind",
		"sha256",
		"size",
		"url",
	]);
});

test("LSAC36 C13 passed", async () => {
	const service = new ArtifactService(
		(await import("drizzle-orm/bun-sql")).drizzle(db),
		objects,
	);
	const result = await service.put({
		organizationId,
		runId,
		stepId,
		kind: "report",
		key: "log-check",
		bytes: Buffer.from("report"),
	});
	const messages: string[] = [];
	const spies = [
		spyOn(console, "log").mockImplementation((...args) => messages.push(args.join(" "))),
		spyOn(console, "info").mockImplementation((...args) => messages.push(args.join(" "))),
		spyOn(console, "warn").mockImplementation((...args) => messages.push(args.join(" "))),
		spyOn(console, "error").mockImplementation((...args) => messages.push(args.join(" "))),
		spyOn(console, "debug").mockImplementation((...args) => messages.push(args.join(" "))),
	];
	try {
		expect((await request(result.id)).status).toBe(200);
		expect(messages.join("\\n")).not.toContain("private.invalid");
		expect(messages.join("\\n")).not.toContain("never-log-this");
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
});

test("LSAC36 C14 passed", async () => {
	expect((await request("not-a-uuid")).status).toBe(400);
	const service = new ArtifactService(
		(await import("drizzle-orm/bun-sql")).drizzle(db),
		objects,
	);
	const result = await service.put({
		organizationId,
		runId,
		stepId,
		kind: "report",
		key: "storage-error",
		bytes: Buffer.from("report"),
	});
	objects.failChecksum = true;
	try {
		const response = await request(result.id);
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ code: "unavailable" });
	} finally {
		objects.failChecksum = false;
	}
});

test("LSAC36 C15 passed", async () => {
	await api.close();
	api = await createApi(env, objects);
	await api.app.listen(0, "127.0.0.1");
	base = await api.app.getUrl();
	for (let index = 0; index < 100; index++)
		expect((await request("invalid-id")).status).toBe(400);
	const response = await request("invalid-id");
	expect(response.status).toBe(429);
	expect(response.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
	expect(await response.json()).toEqual({ code: "rate_limited" });
});
