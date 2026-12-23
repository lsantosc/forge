import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";

export type ArtifactKind = "plan" | "diff" | "log" | "report" | "checkpoint";
export type ArtifactInput = {
	organizationId: string;
	runId: string;
	stepId: string;
	kind: ArtifactKind;
	key: string;
	bytes: Uint8Array | AsyncIterable<Uint8Array>;
};
export type ArtifactRecord = { id: string; sha256: string; size: number };
export type ArtifactObjects = {
	putIfAbsent(key: string, bytes: Uint8Array, sha256: string): Promise<boolean>;
	checksum(key: string): Promise<string | null>;
	delete(key: string): Promise<void>;
	signedGet(key: string, expiresIn: number): Promise<string>;
};

export class ArtifactError extends Error {
	constructor(
		readonly code: "invalid_input" | "not_found" | "conflict" | "unavailable",
	) {
		super(code);
	}
}

const notFound = () => new ArtifactError("not_found");
const unavailable = () => new ArtifactError("unavailable");
const hash = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const kinds = new Set<ArtifactKind>([
	"plan",
	"diff",
	"log",
	"report",
	"checkpoint",
]);
const invalidInput = () => new ArtifactError("invalid_input");

async function collectBytes(input: ArtifactInput["bytes"]) {
	if (input instanceof Uint8Array) return input;
	const chunks: Uint8Array[] = [];
	try {
		for await (const chunk of input) {
			if (!(chunk instanceof Uint8Array)) throw invalidInput();
			chunks.push(chunk);
		}
	} catch {
		throw invalidInput();
	}
	return Buffer.concat(chunks);
}

export function sanitizeArtifact(input: Uint8Array) {
	let content = Buffer.from(input).toString("utf8");
	content = content
		.replace(/(authorization\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
		.replace(/(cookie\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
		.replace(
			/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[A-Z0-9]{16})\b/g,
			"[REDACTED]",
		)
		.replace(
			/((?:password|secret|token|api[_-]?key)\s*[:=]\s*["']?)[^\s"',;&}]+/gi,
			"$1[REDACTED]",
		)
		.replace(/(https?:\/\/[^:\s/@]+:)[^@\s/]+@/gi, "$1[REDACTED]@")
		.replace(/https?:\/\/[^\s]+/gi, (value) => {
			try {
				const url = new URL(value);
				for (const key of url.searchParams.keys())
					if (/token|secret|password|key|auth/i.test(key))
						url.searchParams.set(key, "[REDACTED]");
				if (url.hash) url.hash = "[REDACTED]";
				return url.toString();
			} catch {
				return value;
			}
		});
	return Buffer.from(content, "utf8");
}

type Row = {
	id: string;
	kind: ArtifactKind;
	sha256: string;
	size: number | bigint;
	status: string;
	object_key: string;
	expires_at: Date | string;
};
const first = async <T>(query: SQL, db: BunSQLDatabase) =>
	(await db.execute(query))[0] as T | undefined;

export class ArtifactService {
	constructor(
		private readonly db: BunSQLDatabase,
		private readonly objects: ArtifactObjects,
		private readonly now: () => number = Date.now,
	) {}

	async put(input: ArtifactInput): Promise<ArtifactRecord> {
		if (
			!input ||
			![input.organizationId, input.runId, input.stepId].every((value) =>
				uuid.test(value),
			) ||
			!kinds.has(input.kind) ||
			typeof input.key !== "string" ||
			!input.key.length ||
			input.key.includes("\0") ||
			!(input.bytes instanceof Uint8Array) &&
			(!input.bytes || typeof input.bytes[Symbol.asyncIterator] !== "function")
		)
			throw invalidInput();
		const valid = await first<{ id: string }>(
			sql`
      select s.id from forge.steps s
      join forge.runs r on r.organization_id=s.organization_id and r.id=s.run_id
      where s.organization_id=${input.organizationId} and r.id=${input.runId} and s.id=${input.stepId}
    `,
			this.db,
		);
		if (!valid) throw notFound();

		const bytes = sanitizeArtifact(await collectBytes(input.bytes));
		const sha256 = hash(bytes);
		const size = bytes.byteLength;
		const inserted = await first<Row>(
			sql`
      insert into forge.artifacts(organization_id,step_id,kind,key,sha256,size,status,object_key,expires_at)
      values(${input.organizationId},${input.stepId},${input.kind},${input.key},${sha256},${size},'pending',
        ${input.organizationId + "/" + input.stepId + "/" + crypto.randomUUID()},
        ${new Date(this.now() + 30 * 24 * 60 * 60 * 1000)})
      on conflict(organization_id,step_id,kind,key) do nothing returning id,sha256,size,status,object_key,expires_at
    `,
			this.db,
		);
		const row =
			inserted ??
			(await first<Row>(
				sql`
      select id,kind,sha256,size,status,object_key,expires_at from forge.artifacts
      where organization_id=${input.organizationId} and step_id=${input.stepId} and kind=${input.kind} and key=${input.key}
      for update
    `,
				this.db,
			));
		if (!row) throw unavailable();
		if (row.sha256 !== sha256) throw new ArtifactError("conflict");
		if (row.status === "ready") return { id: row.id, sha256, size };
		if (row.status !== "pending") throw notFound();

		try {
			await this.objects.putIfAbsent(row.object_key, bytes, sha256);
			if ((await this.objects.checksum(row.object_key)) !== sha256)
				throw unavailable();
			await this.db.execute(
				sql`update forge.artifacts set status='ready' where id=${row.id} and status='pending'`,
			);
			return { id: row.id, sha256, size };
		} catch (error) {
			if (error instanceof ArtifactError) throw error;
			throw unavailable();
		}
	}

	async read(organizationId: string, id: string) {
		const row = await first<Row>(
			sql`
      select id,kind,sha256,size,status,object_key,expires_at from forge.artifacts
      where organization_id=${organizationId} and id=${id} and status='ready'
    `,
			this.db,
		);
		if (!row) throw notFound();
		const remaining = Math.floor(
			(new Date(row.expires_at).getTime() - this.now()) / 1000,
		);
		if (remaining < 1) throw notFound();
		try {
			if ((await this.objects.checksum(row.object_key)) !== row.sha256)
				throw notFound();
			const expiresIn = Math.min(300, remaining);
			return {
				kind: row.kind,
				sha256: row.sha256,
				size: Number(row.size),
				url: await this.objects.signedGet(row.object_key, expiresIn),
				expiresAt: new Date(this.now() + expiresIn * 1000).toISOString(),
			};
		} catch (error) {
			if (error instanceof ArtifactError) throw error;
			throw unavailable();
		}
	}

	async cleanup() {
		let removed = 0;
		let failed = 0;
		for (;;) {
			let result: boolean | "failed";
			try {
				result = await this.db.transaction(async (tx) => {
					const row = await first<Row>(
						sql`
            select id,sha256,size,status,object_key,expires_at from forge.artifacts
            where expires_at <= ${new Date(this.now())} and status in ('pending','ready','expired')
            order by expires_at limit 1 for update skip locked
          `,
						tx,
					);
					if (!row) return false;
					await tx.execute(
						sql`update forge.artifacts set status='expired' where id=${row.id}`,
					);
					try {
						await this.objects.delete(row.object_key);
						await tx.execute(
							sql`update forge.artifacts set status='removed' where id=${row.id}`,
						);
						removed++;
					} catch {
						failed++;
						return "failed";
					}
					return true;
				});
			} catch {
				return { removed, failed: failed + 1 };
			}
			if (!result) return { removed, failed };
			if (result === "failed") return { removed, failed };
		}
	}
}
