import { ArtifactError, type ArtifactService } from "@forge/artifacts";
import type { INestApplication } from "@nestjs/common";
import type { IncomingMessage, ServerResponse } from "node:http";

type Request = IncomingMessage & { params: { slug: string; id: string } };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function mountArtifacts(
	app: INestApplication,
	authorize: ReturnType<typeof import("./authorization.js").authorization>,
	artifacts: ArtifactService,
) {
	const limits = new Map<string, { started: number; count: number }>();
	let calls = 0;
	const limited = (peer: string, now = Date.now()) => {
		if (++calls % 100 === 0)
			for (const [key, value] of limits)
				if (now - value.started >= 60_000) limits.delete(key);
		const current = limits.get(peer);
		if (!current || now - current.started >= 60_000) {
			limits.set(peer, { started: now, count: 1 });
			return 0;
		}
		if (current.count >= 100)
			return Math.max(1, Math.ceil((60_000 - (now - current.started)) / 1000));
		current.count++;
		return 0;
	};
	app
		.getHttpAdapter()
		.get(
			"/api/organizations/:slug/artifacts/:id",
			async (req: Request, res: ServerResponse) => {
				res.setHeader("Cache-Control", "no-store");
				res.setHeader("Content-Type", "application/json");
				const retryAfter = limited(
					`${req.socket.remoteAddress ?? "unknown"}:artifact-read`,
				);
				if (retryAfter) {
					res.setHeader("Retry-After", String(retryAfter));
					res.writeHead(429);
					res.end(JSON.stringify({ code: "rate_limited" }));
					return;
				}
				if (!uuid.test(req.params.id)) {
					res.writeHead(400);
					res.end(JSON.stringify({ code: "invalid_input" }));
					return;
				}
				try {
					const result = await authorize(
						req,
						req.params.slug,
						"read",
						(scope) =>
							artifacts.read(scope.organizationId, req.params.id.toLowerCase()),
					);
					res.writeHead(result.status);
					res.end(JSON.stringify(result.body));
				} catch (error) {
					const status =
						error instanceof ArtifactError
							? error.code === "invalid_input"
								? 400
								: error.code === "not_found"
									? 404
									: error.code === "conflict"
										? 409
										: 503
							: 503;
					const code =
						error instanceof ArtifactError ? error.code : "unavailable";
					res.writeHead(status);
					res.end(JSON.stringify({ code }));
				}
			},
		);
}
