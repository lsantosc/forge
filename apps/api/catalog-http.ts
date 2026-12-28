import { prepareLinear } from "./linear-import.js";
import type { LinearFetch } from "./linear.js";
import { buffer } from "node:stream/consumers";
import {
  actionFor,
  catalog,
  operations,
  paginated,
  prefix,
  idempotencyKey,
  page,
  uuid,
  type Operation,
} from "@forge/contracts";
import type { INestApplication } from "@nestjs/common";
import { SQL } from "bun";
import { z } from "zod";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { authorization } from "./authorization.js";
import { CatalogError, perform, replay, type Params } from "./catalog.js";

type Request = IncomingMessage & { params: Record<string, string> };
const invalid = () => new CatalogError(400, "invalid_input");
function decode(raw: Buffer | undefined) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw invalid();
  }
}
function input(raw: string, req: Request, op: Operation) {
  const [method, , schema] = catalog[op];
  const params: Params = {};
  for (const name of ["projectId", "repositoryId", "taskId"] as const) {
    const value = req.params[name];
    if (value !== undefined) params[name] = uuid.parse(value).toLowerCase();
  }
  const query: Record<string, unknown> = Object.create(null);
  for (const [key, value] of new URLSearchParams(req.url?.split(/\?(.*)/s)[1])) {
    if (!paginated.has(op) || key in query) throw invalid();
    query[key] = key === "limit" && /^\d+$/.test(value) ? Number(value) : value;
  }
  const pagination = page.parse(query);
  const header = req.headers["idempotency-key"];
  const key = header === undefined ? undefined : idempotencyKey.parse(header);
  if (key && (method !== "POST" || op === "importLinear")) throw invalid();
  if (!schema && raw) throw invalid();
  if (
    schema &&
    req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  )
    throw invalid();
  let data: unknown;
  if (schema) {
    try {
      data = JSON.parse(raw);
    } catch {
      throw invalid();
    }
  }
  const body = schema ? schema.parse(data) : {};
  return { params, body, pagination, key };
}
function failure(error: unknown, method: string) {
  if (error instanceof CatalogError) return error;
  if (error instanceof z.ZodError) return invalid();
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  if (cause instanceof SQL.PostgresError) {
    if (cause.errno === "23505") return new CatalogError(409, "duplicate");
    if (cause.errno === "23503" || cause.errno === "23001")
      return method === "DELETE"
        ? new CatalogError(409, "in_use")
        : new CatalogError(404, "not_found");
    if (["22021", "22P05", "54000"].includes(cause.errno ?? "")) return invalid();
  }
  return new CatalogError(500, "internal_error");
}
export function mountCatalog(
  app: INestApplication,
  authorize: ReturnType<typeof authorization>,
  env: NodeJS.ProcessEnv,
  linearFetch: LinearFetch,
) {
  const adapter = app.getHttpAdapter();
  for (const op of operations) {
    const [method, path, , output] = catalog[op];
    const verb = method.toLowerCase() as "get" | "post" | "patch" | "put" | "delete";
    adapter[verb](prefix + path, async (req: Request, res: ServerResponse) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json");
      try {
        const org = req.params.slug;
        let pending: Awaited<ReturnType<typeof prepareLinear>> | undefined;
        let result = await authorize(
          req,
          org,
          actionFor(op),
          async (scope, raw) => {
            const { params, body, pagination, key } = input(decode(raw), req, op);
            if (op === "configureLinear" || op === "importLinear") {
              if (!params.projectId) throw invalid();
              pending = await prepareLinear(scope, params.projectId, op, body, env, linearFetch);
              return null;
            }
            const create = () => perform(scope, op, params, body, pagination);
            const concrete = `/api/organizations/${org}${path.replace(":projectId", params.projectId ?? "")}`;
            return key ? replay(scope, concrete, key, body, create) : create();
          },
          () => buffer(req),
        );
        let success = method === "POST" ? 201 : output ? 200 : 204;
        if (pending) {
          const save = await pending();
          result = await authorize(req, org, actionFor(op), async (scope) => {
            const saved = await save(scope);
            success = saved.status;
            return saved.body;
          });
        }
        const status = result.status === 200 ? success : result.status;
        res.writeHead(status);
        res.end(status === 204 ? undefined : JSON.stringify(result.body));
      } catch (error) {
        const { status, code } = failure(error, method);
        res.writeHead(status);
        res.end(JSON.stringify({ code }));
      }
    });
  }
}
