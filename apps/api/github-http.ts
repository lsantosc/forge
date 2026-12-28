import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { INestApplication } from "@nestjs/common";
import { sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { z } from "zod";
import type { authorization } from "./authorization.js";
import { decimal, Denied, lock, requestLink } from "./github.js";

class Invalid extends Error {}
async function raw(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 25 * 1024 * 1024) throw new Invalid();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function parse(body: Buffer) {
  try {
    return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(body));
  } catch {
    throw new Invalid();
  }
}
const remote = z.object({ id: z.int().positive() });
async function deliver(
  db: BunSQLDatabase,
  app: string,
  delivery: string,
  event: string,
  body: Buffer,
) {
  const digest = createHash("sha256").update(body).digest("hex");
  await db.transaction(async (tx) => {
    const inserted = await tx.execute(
      sql`insert into forge.github_deliveries values(${app},${delivery},${digest}) on conflict do nothing returning delivery_id`,
    );
    if (!inserted.length) {
      const [prior] = await tx.execute(
        sql`select digest from forge.github_deliveries where app_id=${app} and delivery_id=${delivery}`,
      );
      if (prior.digest !== digest) throw new Invalid();
      return;
    }
    const data = parse(body);
    if (event !== "installation" && event !== "installation_repositories") return;
    const { installation, action } = z
      .object({ installation: remote, action: z.string() })
      .parse(data);
    const id = String(installation.id);
    await lock(tx, id);
    if (event === "installation" && (action === "deleted" || action === "suspend")) {
      await tx.execute(
        sql`update forge.github_installations set status=${action === "deleted" ? "revoked" : "suspended"} where installation_id=${id} and status<>'revoked'`,
      );
      await tx.execute(sql`delete from forge.github_grants where installation_id=${id}`);
    } else if (event === "installation_repositories" && action === "removed") {
      const repos = z.array(remote).min(1).parse(data.repositories_removed);
      await tx.execute(
        sql`delete from forge.github_grants where installation_id=${id} and github_repo_id in (${sql.join(
          repos.map((r) => sql`${r.id}`),
          sql`,`,
        )})`,
      );
    } else return;
    await tx.execute(
      sql`update forge.github_requests set consumed=true where installation_id=${id} and not consumed`,
    );
  });
}
function send(res: ServerResponse, status: number, body?: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}
export function mountGithub(
  app: INestApplication,
  authorize: ReturnType<typeof authorization>,
  db: BunSQLDatabase,
  env: NodeJS.ProcessEnv,
) {
  const adapter = app.getHttpAdapter();
  function route(path: string, hook: boolean) {
    let reset = 0,
      count = 0;
    adapter.post(
      path,
      async (req: IncomingMessage & { params: { slug: string } }, res: ServerResponse) => {
        try {
          const now = Date.now();
          if (now >= reset) {
            reset = now + 60000;
            count = 0;
          }
          if (++count > 120) {
            res.setHeader("Retry-After", Math.ceil((reset - now) / 1000));
            return send(res, 429, { code: "rate_limited" });
          }
          if (!hook) {
            const result = await authorize(
              req,
              req.params.slug,
              "administer",
              ({ tx, organizationId }, body) => requestLink(tx, organizationId, parse(body!)),
              () => raw(req),
            );
            return send(res, result.status === 200 ? 202 : result.status, result.body);
          }
          const appId = decimal.safeParse(env.GITHUB_APP_ID);
          if (!appId.success || !env.GITHUB_WEBHOOK_SECRET) throw Error();
          const body = await raw(req);
          const signature = req.headers["x-hub-signature-256"];
          if (
            typeof signature !== "string" ||
            !/^sha256=[0-9a-f]{64}$/.test(signature) ||
            ![env.GITHUB_WEBHOOK_SECRET, env.GITHUB_WEBHOOK_SECRET_PREVIOUS].some(
              (secret) =>
                secret &&
                timingSafeEqual(
                  createHmac("sha256", secret).update(body).digest(),
                  Buffer.from(signature.slice(7), "hex"),
                ),
            )
          )
            return send(res, 401, { code: "invalid_signature" });
          await deliver(
            db,
            appId.data,
            z
              .string()
              .regex(/^[\w-]{1,128}$/)
              .parse(req.headers["x-github-delivery"]),
            z.string().min(1).parse(req.headers["x-github-event"]),
            body,
          );
          send(res, 204);
        } catch (e) {
          if (e instanceof Invalid || e instanceof z.ZodError)
            return send(res, 400, { code: "invalid_input" });
          if (e instanceof Denied) return send(res, 409, { code: "conflict" });
          send(res, 503, { code: "unavailable" });
        }
      },
    );
  }
  route("/api/organizations/:slug/github/installations", false);
  route("/api/webhooks/github", true);
}
