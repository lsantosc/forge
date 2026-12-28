import { selection } from "./github.js";
import {
  catalog,
  operations,
  paginated,
  prefix,
  actionFor,
  idempotencyKey,
  uuid,
  slug,
  page,
} from "@forge/contracts";
import { z } from "zod";
const paths: Record<string, Record<string, unknown>> = {};
const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: "input", target: "draft-2020-12" });
const content = (s: z.ZodType) => ({ "application/json": { schema: schema(s) } });
for (const op of operations) {
  const [method, path, input, output] = catalog[op];
  const route = (prefix + path).replace(/:(\w+)/g, "{$1}");
  const parameters: object[] = Array.from(route.matchAll(/\{(\w+)\}/g), ([, name]) => ({
    name,
    in: "path",
    required: true,
    schema: schema(name === "slug" ? slug : uuid),
  }));
  if (paginated.has(op))
    for (const [name, param] of Object.entries(page.shape))
      parameters.push({ name, in: "query", schema: schema(param) });
  if (method === "POST" && op !== "importLinear")
    parameters.push({
      name: "Idempotency-Key",
      in: "header",
      description: "Repetição por usuário, organização e caminho por 24 horas.",
      schema: schema(idempotencyKey),
    });
  if (method !== "GET")
    parameters.push({
      name: "Origin",
      in: "header",
      required: true,
      schema: { type: "string", format: "uri" },
    });
  const responses: Record<number, object> = {};
  responses[method === "POST" ? 201 : output ? 200 : 204] = {
    description: "Sucesso",
    ...(output && { content: content(output) }),
  };
  const errors: Record<number, string[]> = {
    400: ["invalid_input"],
    401: ["unauthenticated"],
    404: ["not_found"],
    500: ["internal_error"],
  };
  if (method !== "GET") errors[403] = ["forbidden"];
  if (method === "POST") errors[409] = ["duplicate", "idempotency_conflict"];
  if (method === "PATCH")
    errors[409] = op === "editRepository" ? ["duplicate", "in_use"] : ["duplicate"];
  if (method === "DELETE" && op !== "disconnectLinear") errors[409] = ["in_use"];
  if (op === "configureLinear" || op === "importLinear") {
    errors[409] = ["linear_not_configured", "mapping_changed"];
    if (op === "importLinear") {
      errors[409].push("duplicate");
      responses[200] = { ...responses[201], description: "Tarefa já importada" };
    }
    errors[502] = ["linear_error"];
    errors[503] = ["linear_unavailable"];
  }
  for (const [status, codes] of Object.entries(errors))
    responses[Number(status)] = {
      description: codes.join(", "),
      content: content(z.strictObject({ code: z.enum(codes) })),
    };
  const action = actionFor(op);
  paths[route] ??= {};
  const entry = paths[route];
  entry[method.toLowerCase()] = {
    operationId: op,
    security: [{ session: [] }],
    "x-roles":
      action === "read"
        ? ["admin", "operator", "reader"]
        : action === "execute"
          ? ["admin", "operator"]
          : ["admin"],
    parameters,
    ...(input && { requestBody: { required: true, content: content(input) } }),
    responses,
  };
}
const artifactRoute = "/api/organizations/{slug}/artifacts/{id}";
const artifactResponse = z.strictObject({
  kind: z.enum(["plan", "diff", "log", "report", "checkpoint"]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().nonnegative(),
  url: z.url(),
  expiresAt: z.iso.datetime(),
});
paths[artifactRoute] = {
  get: {
    operationId: "getArtifact",
    security: [{ session: [] }],
    "x-roles": ["admin", "operator", "reader"],
    parameters: [
      { name: "slug", in: "path", required: true, schema: schema(slug) },
      { name: "id", in: "path", required: true, schema: schema(uuid) },
    ],
    responses: {
      200: { description: "Signed GET URL", content: content(artifactResponse) },
      400: {
        description: "invalid_input",
        content: content(z.strictObject({ code: z.literal("invalid_input") })),
      },
      401: {
        description: "unauthenticated",
        content: content(z.strictObject({ code: z.literal("unauthenticated") })),
      },
      404: {
        description: "not_found",
        content: content(z.strictObject({ code: z.literal("not_found") })),
      },
      429: {
        description: "rate_limited; includes Retry-After",
        headers: { "Retry-After": { schema: { type: "string", pattern: "^[1-9][0-9]*$" } } },
        content: content(z.strictObject({ code: z.literal("rate_limited") })),
      },
      503: {
        description: "unavailable",
        content: content(z.strictObject({ code: z.literal("unavailable") })),
      },
    },
  },
};
function githubResponses(statuses: number[]) {
  const errors: Record<number, string> = {
    400: "invalid_input",
    401: "unauthenticated",
    403: "forbidden",
    404: "not_found",
    409: "conflict",
    429: "rate_limited",
    503: "unavailable",
  };
  return Object.fromEntries(
    statuses.map((status) => {
      const code = status === 401 && statuses.includes(204) ? "invalid_signature" : errors[status];
      if (status === 204) return [status, { description: "Accepted" }];
      return [
        status,
        {
          description: code ?? "Pending",
          content: content(
            code
              ? z.strictObject({ code: z.literal(code) })
              : z.strictObject({ requestId: uuid, status: z.literal("pending") }),
          ),
          ...(status === 429 && { headers: { "Retry-After": { schema: { type: "integer" } } } }),
        },
      ];
    }),
  );
}
paths["/api/organizations/{slug}/github/installations"] = {
  post: {
    operationId: "requestGithubInstallation",
    security: [{ session: [] }],
    parameters: [{ name: "slug", in: "path", required: true, schema: schema(slug) }],
    requestBody: { required: true, content: content(selection) },
    responses: githubResponses([202, 400, 401, 403, 404, 409, 429, 503]),
  },
};
paths["/api/webhooks/github"] = {
  post: {
    operationId: "githubWebhook",
    parameters: ["X-Hub-Signature-256", "X-GitHub-Delivery", "X-GitHub-Event"].map((name) => ({
      name,
      in: "header",
      required: true,
      schema: { type: "string" },
    })),
    requestBody: { required: true, content: content(z.looseObject({})) },
    responses: githubResponses([204, 400, 401, 429, 503]),
  },
};
export const openapi = {
  openapi: "3.1.0",
  info: { title: "Forge", version: "1.0.0" },
  components: {
    securitySchemes: {
      session: {
        type: "apiKey",
        in: "cookie",
        name: "__Secure-better-auth.session_token",
        description: "Em HTTP local usar better-auth.session_token.",
      },
    },
  },
  paths,
};
if (import.meta.main)
  await Bun.write(`${import.meta.dir}/../openapi.json`, `${JSON.stringify(openapi, null, 2)}\n`);
