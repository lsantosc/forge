import type { INestApplication } from "@nestjs/common";
import type { SQL } from "bun";
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

const registration = z.strictObject({ runnerId: z.uuid() });
const heartbeat = registration.extend({ sessionId: z.uuid() });

async function body(req: IncomingMessage) {
	if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? ""))
		return;
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > 4096) return;
		chunks.push(chunk);
	}
	return JSON.parse(
		new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)),
	);
}

export function mountRunners(app: INestApplication, sql: SQL) {
	app.use(
		async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
			const path = req.url;
			const register = path === "/api/v1/runners/register";
			if (
				req.method !== "POST" ||
				(!register && path !== "/api/v1/runners/heartbeat")
			)
				return next();
			const send = (status: number, code?: string, data?: object) => {
				res.writeHead(status, {
					"Cache-Control": "no-store",
					"Content-Type": "application/json",
				});
				res.end(JSON.stringify(code ? { code, message: code } : data));
			};
			const denied = () => send(401, "INVALID_RUNNER");
			const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
				req.headers.authorization ?? "",
			)?.[1];
			if (!token) return denied();
			const parsed = (register ? registration : heartbeat).safeParse(
				await body(req).catch(() => null),
			);
			if (!parsed.success) return send(400, "INVALID_REQUEST");
			const { runnerId } = parsed.data;
			const sessionId =
				"sessionId" in parsed.data ? parsed.data.sessionId : null;
			const digest = createHash("sha256").update(token).digest();
			try {
				const [row] =
					await sql`select encode(token_sha256,'hex') as hash from forge.runners
        where id=${runnerId} and revoked_at is null`;
				if (!row || !timingSafeEqual(digest, Buffer.from(row.hash, "hex")))
					return denied();
				// Fence stale processes and concurrent revocation at the write itself.
				const [updated] =
					await sql`update forge.runners set last_seen_at=clock_timestamp(),
        session_id=coalesce(${sessionId}::uuid,gen_random_uuid())
        where id=${runnerId} and token_sha256=decode(${row.hash},'hex') and revoked_at is null
        and (${register} or session_id=${sessionId}::uuid)
        returning organization_id,session_id`;
				if (!updated) {
					const [valid] =
						await sql`select 1 from forge.runners where id=${runnerId}
          and token_sha256=decode(${row.hash},'hex') and revoked_at is null`;
					return valid ? send(409, "STALE_SESSION") : denied();
				}
				return register
					? send(200, undefined, {
							runnerId,
							sessionId: updated.session_id,
							organizationId: updated.organization_id,
						})
					: send(204);
			} catch {
				return send(503, "RUNNER_UNAVAILABLE");
			}
		},
	);
}
