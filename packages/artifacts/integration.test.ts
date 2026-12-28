import { afterAll, beforeAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import {
	ArtifactError,
	ArtifactService,
	type ArtifactInput,
	type ArtifactObjects,
} from "./index.js";

const url = process.env.TEST_DATABASE_URL ?? "";
const dbName = process.env.FORGE_TEST_DB ?? "";
if (
	!/^forge_test_[a-f0-9]{32}$/.test(dbName) ||
	new URL(url).pathname !== `/${dbName}`
)
	throw Error("Use bun run test:db");
const db = new SQL(url);
const orm = drizzle(db);
const uuid = () => crypto.randomUUID();
const hash = (bytes: Uint8Array) =>
	new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

class MemoryObjects implements ArtifactObjects {
	readonly values = new Map<string, Uint8Array>();
	failAfterPut = false;
	failDelete = false;
	ttl: number[] = [];
	async putIfAbsent(key: string, bytes: Uint8Array) {
		if (this.values.has(key)) return false;
		this.values.set(key, Buffer.from(bytes));
		if (this.failAfterPut) {
			this.failAfterPut = false;
			throw Error("simulated process failure after PUT");
		}
		return true;
	}
	async checksum(key: string) {
		const value = this.values.get(key);
		return value ? hash(value) : null;
	}
	async delete(key: string) {
		if (this.failDelete) {
			this.failDelete = false;
			throw Error("simulated delete failure");
		}
		this.values.delete(key);
	}
	async signedGet(key: string, expiresIn: number) {
		this.ttl.push(expiresIn);
		return `https://private.invalid/${key}?signature=hidden&expires=${expiresIn}`;
	}
}

let organizationId: string;
let otherOrganizationId: string;
let runId: string;
let otherRunId: string;
let stepId: string;
let otherStepId: string;
beforeAll(async () => {
	organizationId = uuid();
	otherOrganizationId = uuid();
	const projectId = uuid();
	const repositoryId = uuid();
	const taskId = uuid();
	runId = uuid();
	otherRunId = uuid();
	stepId = uuid();
	otherStepId = uuid();
	await db`insert into forge.organizations(id,slug) values (${organizationId},${`artifacts-${organizationId.slice(0, 8)}`}),(${otherOrganizationId},${`artifacts-${otherOrganizationId.slice(0, 8)}`})`;
	await db`insert into forge.projects(id,organization_id,slug) values (${projectId},${organizationId},'project')`;
	await db`insert into forge.repositories(id,organization_id,canonical_url) values (${repositoryId},${organizationId},'https://git.example/artifacts/repo')`;
	await db`insert into forge.project_repositories(organization_id,project_id,repository_id) values (${organizationId},${projectId},${repositoryId})`;
	await db`insert into forge.tasks(id,organization_id,project_id,key) values (${taskId},${organizationId},${projectId},'LSAC-36')`;
	await db`insert into forge.runs(id,organization_id,project_id,task_id,repository_id) values (${runId},${organizationId},${projectId},${taskId},${repositoryId}),(${otherRunId},${organizationId},${projectId},${taskId},${repositoryId})`;
	await db`insert into forge.steps(id,organization_id,run_id,position) values (${stepId},${organizationId},${runId},0),(${otherStepId},${organizationId},${runId},1)`;
});
afterAll(() => db.close());

function setup(now = Date.now()) {
	const objects = new MemoryObjects();
	const service = new ArtifactService(orm, objects, () => now);
	const input = (overrides: Partial<ArtifactInput> = {}): ArtifactInput => ({
		organizationId,
		runId,
		stepId,
		kind: "log",
		key: uuid(),
		bytes: Buffer.from("evidence", "utf8"),
		...overrides,
	});
	return { objects, service, input };
}

test("LSAC36 C1 passed", async () => {
	const { service, input } = setup();
	const ids = [];
	for (const kind of ["plan", "diff", "log", "report", "checkpoint"] as const)
		ids.push((await service.put(input({ kind, key: "same" }))).id);
	ids.push((await service.put(input({ stepId: otherStepId, key: "same" }))).id);
	expect(new Set(ids).size).toBe(6);
});

test("LSAC36 C2 passed", async () => {
	const { service, objects, input } = setup();
	for (const bad of [
		{ organizationId: otherOrganizationId },
		{ runId: otherRunId },
		{ stepId: uuid() },
	])
		await expect(service.put(input(bad))).rejects.toMatchObject({
			code: "not_found",
		});
	expect(objects.values.size).toBe(0);
});

test("LSAC36 C4 passed", async () => {
	const { service, objects, input } = setup();
	const chunked = (async function* () {
		yield Buffer.from(
			"Authorization: Bearer ghp_123456789012",
		);
		yield Buffer.from(
			"34567890\nCookie: sid=private\napi_key=private-key\nhttps://example.test/run?token=url-secret#access_token=fragment-secret\n",
		);
	})();
	const result = await service.put(input({ bytes: chunked }));
	const saved = [...objects.values.values()][0].toString();
	for (const secret of [
		"ghp_12345678901234567890",
		"sid=private",
		"private-key",
		"url-secret",
		"fragment-secret",
	])
		expect(saved).not.toContain(secret);
	expect(result.sha256).toBe(hash(Buffer.from(saved)));
});

test("LSAC36 C5 passed", async () => {
	const { service, input } = setup();
	expect((await service.put(input({ bytes: Buffer.from("á") }))).size).toBe(2);
});

test("LSAC36 C6 passed", async () => {
	const { service, objects, input } = setup();
	const artifact = await service.put(input());
	const key = [...objects.values.keys()][0];
	objects.values.set(key, Buffer.from("tampered"));
	await expect(
		service.read(organizationId, artifact.id),
	).rejects.toBeInstanceOf(ArtifactError);
	await expect(service.read(organizationId, artifact.id)).rejects.toMatchObject(
		{ code: "not_found" },
	);
});

test("LSAC36 C7 passed", async () => {
	const { service, objects, input } = setup();
	const concurrent = input({ key: "concurrent" });
	const same = await Promise.all([
		service.put(concurrent),
		service.put(concurrent),
	]);
	expect(same[0].id).toBe(same[1].id);
	objects.failAfterPut = true;
	const recoverable = input({ key: "put-before-failure" });
	await expect(service.put(recoverable)).rejects.toMatchObject({
		code: "unavailable",
	});
	expect((await service.put(recoverable)).id).toBeString();
	expect((await service.put(recoverable)).id).toBe(
		(
			await db`select id from forge.artifacts where organization_id=${organizationId} and step_id=${stepId} and kind='log' and key='put-before-failure'`
		)[0].id,
	);
});

test("LSAC36 C8 passed", async () => {
	const { service, objects, input } = setup();
	const first = await service.put(input({ key: "immutable" }));
	const saved = Buffer.from([...objects.values.values()][0]);
	await expect(
		service.put(input({ key: "immutable", bytes: Buffer.from("changed") })),
	).rejects.toMatchObject({ code: "conflict" });
	expect([...objects.values.values()][0]).toEqual(saved);
	expect(first.id).toBeString();
});

test("LSAC36 C10 passed", async () => {
	const now = Date.now();
	const { service, objects, input } = setup(now);
	const artifact = await service.put(input());
	expect((await service.read(organizationId, artifact.id)).url).toContain(
		"expires=300",
	);
	expect(objects.ttl).toEqual([300]);
	await db`update forge.artifacts set expires_at=${new Date(now + 43_000)} where id=${artifact.id}`;
	expect(objects.ttl.length).toBe(1);
	const result = await service.read(organizationId, artifact.id);
	expect(result.expiresAt).toBe(new Date(now + 43_000).toISOString());
	expect(objects.ttl.at(-1)).toBe(43);
});

test("LSAC36 C11 passed", async () => {
	const now = Date.now();
	const { service, input } = setup(now);
	const artifact = await service.put(input());
	await db`update forge.artifacts set expires_at=${new Date(now + 999)} where id=${artifact.id}`;
	await expect(service.read(organizationId, artifact.id)).rejects.toMatchObject(
		{ code: "not_found" },
	);
});

test("LSAC36 C12 passed", async () => {
	const now = Date.now();
	const { service, objects, input } = setup(now);
	const artifact = await service.put(input());
	await db`update forge.artifacts set expires_at=${new Date(now)} where id=${artifact.id}`;
	objects.failDelete = true;
	expect(await service.cleanup()).toEqual({ removed: 0, failed: 1 });
	expect(
		(await db`select status from forge.artifacts where id=${artifact.id}`)[0]
			.status,
	).toBe("expired");
	expect(await service.cleanup()).toEqual({ removed: 1, failed: 0 });
	expect(
		(await db`select status from forge.artifacts where id=${artifact.id}`)[0]
			.status,
	).toBe("removed");
});

test("LSAC40 C14 - private TLC retention and links", async () => {
	const now = Date.now();
	const { service, objects, input } = setup(now);
	const artifact = await service.put(
		input({ kind: "report", key: "tlc/v1/" + uuid() + "/manifest.json" }),
	);
	const [row] =
		await db`select expires_at from forge.artifacts where id=${artifact.id}`;
	expect(new Date(row.expires_at).getTime()).toBe(now + 30 * 86400000);
	await expect(
		service.read(otherOrganizationId, artifact.id),
	).rejects.toMatchObject({ code: "not_found" });
	expect(objects.ttl).toHaveLength(0);
	await service.read(organizationId, artifact.id);
	await db`update forge.artifacts set expires_at=${new Date(now + 17000)} where id=${artifact.id}`;
	await service.read(organizationId, artifact.id);
	expect(objects.ttl).toEqual([300, 17]);
});
