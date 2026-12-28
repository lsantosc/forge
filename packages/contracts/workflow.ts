import { isNode, parseDocument, visit, isAlias, isScalar, isPair } from "yaml";
import { z } from "zod";
import { adapterId } from "./adapter-id.js";

const id = z.string().regex(/^[a-z][a-z0-9_-]*$/);
const ids = z.array(id).refine((xs) => new Set(xs).size === xs.length);
const eq = z.strictObject({
  eq: z.tuple([
    z.strictObject({ step: id, field: z.literal("status") }),
    z.enum(["completed", "failed", "cancelled"]),
  ]),
});
type Expr =
  z.infer<typeof eq> | { all: Expr[] } | { any: Expr[] } | { not: Expr };
const expr: z.ZodType<Expr> = z.lazy(() =>
  z.union([
    eq,
    z.strictObject({ all: z.array(expr).min(1) }),
    z.strictObject({ any: z.array(expr).min(1) }),
    z.strictObject({ not: expr }),
  ]),
);
const base = {
  id,
  needs: ids.default([]),
  when: z.strictObject({ condition: id, equals: z.boolean() }).optional(),
};
const step = z
  .discriminatedUnion("type", [
    z.strictObject({
      ...base,
      type: z.literal("agent"),
      adapter: adapterId.pipe(id),
      skill: id,
      plan: id.optional(),
    }),
    z.strictObject({ ...base, type: z.literal("command"), commandId: id }),
    z.strictObject({
      ...base,
      type: z.literal("integration"),
      integrationId: id,
    }),
    z.strictObject({ ...base, type: z.literal("artifact"), source: id }),
    z.strictObject({ ...base, type: z.literal("approval"), plan: id }),
    z.strictObject({ ...base, type: z.literal("condition"), expr }),
    z.strictObject({ ...base, type: z.literal("parallel"), needs: ids.min(2) }),
  ])
  .refine(
    (s) =>
      s.type !== "agent" ||
      (s.skill === "tlc-implement") === (s.plan !== undefined),
    { path: ["plan"] },
  );
type Step = z.infer<typeof step>;
const workflow = z.strictObject({
  version: z.literal(1),
  id,
  steps: z.array(step).min(1),
});
const context = z.strictObject({
  baseSha: z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/),
  policy: z.strictObject({ adapters: ids, commands: ids, integrations: ids }),
  skills: z.record(
    id,
    z.strictObject({ id, sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
  ),
});
type Context = z.infer<typeof context>;
export type WorkflowSnapshot = z.infer<typeof workflow> & Context;
type Code =
  | "INVALID_YAML"
  | "UNSUPPORTED_VERSION"
  | "INVALID_SCHEMA"
  | "INVALID_CONTEXT"
  | "DUPLICATE_ID"
  | "INVALID_REFERENCE"
  | "INVALID_BRANCH"
  | "CYCLE"
  | "NOT_ALLOWED"
  | "MISSING_APPROVAL";
class Diagnostic {
  constructor(
    readonly code: Code,
    readonly path = "",
  ) {}
}

function read(text: string) {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (
    doc.errors.length ||
    doc.warnings.length ||
    doc.directives?.yaml.version !== "1.2"
  )
    throw new Diagnostic("INVALID_YAML");
  visit(doc, (_, node) => {
    if (
      isAlias(node) ||
      (isNode(node) && (node.anchor || node.tag)) ||
      (isPair(node) &&
        (!isScalar(node.key) ||
          typeof node.key.value !== "string" ||
          node.key.value === "<<"))
    )
      throw new Diagnostic("INVALID_YAML");
  });
  const data = doc.toJS();
  if (data?.version !== 1)
    throw new Diagnostic("UNSUPPORTED_VERSION", "/version");
  return data;
}

function validate<T>(schema: z.ZodType<T>, input: unknown, code: Code) {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  // Only schema-owned keys and indexes may reach diagnostics.
  const path =
    code === "INVALID_CONTEXT"
      ? ""
      : result.error.issues[0].path.map((k) => "/" + String(k)).join("");
  throw new Diagnostic(code, path);
}

function references(e: Expr): string[] {
  if ("eq" in e) return [e.eq[0].step];
  if ("not" in e) return references(e.not);
  return ("any" in e ? e.any : e.all).flatMap(references);
}

function required<T>(map: Map<string, T>, key: string): T {
  const value = map.get(key);
  if (value === undefined) throw new Diagnostic("INVALID_REFERENCE", "/steps");
  return value;
}

function order(steps: Step[]) {
  const indexes = new Map<string, number>();
  const followers = new Map<string, string[]>();
  const pending = new Map<string, number>();
  for (const [i, s] of steps.entries()) {
    if (indexes.has(s.id))
      throw new Diagnostic("DUPLICATE_ID", "/steps/" + i + "/id");
    indexes.set(s.id, i);
    followers.set(s.id, []);
    pending.set(s.id, s.needs.length);
  }
  for (const [i, s] of steps.entries()) {
    for (const dep of s.needs.sort()) {
      const list = followers.get(dep);
      if (!list)
        throw new Diagnostic("INVALID_REFERENCE", "/steps/" + i + "/needs");
      list.push(s.id);
    }
  }
  const ready = steps.filter((s) => !s.needs.length).map((s) => s.id);
  const sorted: Step[] = [];
  while (ready.length) {
    ready.sort();
    const next = ready[0];
    ready.shift();
    sorted.push(steps[required(indexes, next)]);
    for (const child of required(followers, next)) {
      const count = required(pending, child) - 1;
      pending.set(child, count);
      if (!count) ready.push(child);
    }
  }
  if (sorted.length !== steps.length) throw new Diagnostic("CYCLE", "/steps");
  return { sorted, indexes };
}

function checkGraph(steps: Step[], ctx: Context) {
  const { sorted, indexes } = order(steps);
  const byId = new Map(steps.map((s) => [s.id, s]));
  const branches = new Map<string, Set<boolean>>();
  const agents = new Set<string>();
  // Every need is mandatory. Its ancestors and branch guards also apply to this step.
  const history = new Map<
    string,
    { ancestors: Set<string>; guards: Map<string, boolean> }
  >();
  for (const s of sorted) {
    const path = "/steps/" + indexes.get(s.id);
    const ancestors = new Set(s.needs);
    const guards = new Map<string, boolean>();
    function guard(key: string, value: boolean) {
      if (guards.has(key) && guards.get(key) !== value)
        throw new Diagnostic("INVALID_BRANCH", path);
      guards.set(key, value);
    }
    for (const dep of s.needs) {
      const prior = required(history, dep);
      for (const a of prior.ancestors) ancestors.add(a);
      for (const [key, value] of prior.guards) guard(key, value);
    }
    if (s.when) {
      const { condition, equals } = s.when;
      if (!s.needs.includes(condition) || !branches.has(condition))
        throw new Diagnostic("INVALID_REFERENCE", path + "/when");
      guard(condition, equals);
      required(branches, condition).add(equals);
    }
    history.set(s.id, { ancestors, guards });
    function ancestor(key: string) {
      if (!ancestors.has(key)) throw new Diagnostic("INVALID_REFERENCE", path);
      return required(byId, key);
    }
    function verifyPlan(key: string) {
      const artifact = ancestor(key);
      if (artifact.type === "artifact") {
        const producer = ancestor(artifact.source);
        if (producer.type === "agent" && producer.skill === "tlc-plan") return;
      }
      throw new Diagnostic("INVALID_REFERENCE", path + "/plan");
    }
    const { policy, skills } = ctx;
    switch (s.type) {
      case "condition":
        references(s.expr).forEach(ancestor);
        branches.set(s.id, new Set());
        break;
      case "artifact":
        if (!["agent", "command"].includes(ancestor(s.source).type))
          throw new Diagnostic("INVALID_REFERENCE", path + "/source");
        break;
      case "approval":
        verifyPlan(s.plan);
        break;
      case "agent": {
        agents.add(s.id);
        if (!Object.hasOwn(skills, s.id) || skills[s.id].id !== s.skill)
          throw new Diagnostic("INVALID_CONTEXT", "/skills");
        if (!policy.adapters.includes(s.adapter))
          throw new Diagnostic("NOT_ALLOWED", path + "/adapter");
        if (s.plan) {
          verifyPlan(s.plan);
          if (
            !Array.from(ancestors).some((key) => {
              const a = required(byId, key);
              return a.type === "approval" && a.plan === s.plan;
            })
          )
            throw new Diagnostic("MISSING_APPROVAL", path + "/plan");
        }
        break;
      }
      case "command":
        if (!policy.commands.includes(s.commandId))
          throw new Diagnostic("NOT_ALLOWED", path + "/commandId");
        break;
      case "integration":
        if (!policy.integrations.includes(s.integrationId))
          throw new Diagnostic("NOT_ALLOWED", path + "/integrationId");
        break;
    }
  }
  if (Object.keys(ctx.skills).length !== agents.size)
    throw new Diagnostic("INVALID_CONTEXT", "/skills");
  for (const [key, values] of branches)
    if (values.size !== 2)
      throw new Diagnostic("INVALID_BRANCH", "/steps/" + indexes.get(key));
  return sorted;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(canonical));
  if (value && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    return Object.freeze(
      Object.fromEntries(
        Object.keys(fields)
          .sort()
          .map((key) => [key, canonical(fields[key])]),
      ),
    );
  }
  return value;
}

export function compileWorkflow(
  yamlText: string,
  input: unknown,
  registry?: () => (id: string) => string | undefined,
):
  | { ok: true; snapshot: WorkflowSnapshot }
  | { ok: false; error: { code: Code; path: string } } {
  try {
    const doc = validate(workflow, read(yamlText), "INVALID_SCHEMA");
    if (registry) {
      const base = validate(
        context.omit({ skills: true }),
        input,
        "INVALID_CONTEXT",
      );
      try {
        const resolve = registry();
        const skills = Object.fromEntries(
          doc.steps.flatMap((step) => {
            if (step.type !== "agent") return [];
            const sha256 = resolve(step.skill);
            if (!sha256) throw Error();
            return [[step.id, { id: step.skill, sha256 }]];
          }),
        );
        input = { ...base, skills };
      } catch {
        throw new Diagnostic("INVALID_CONTEXT", "/skills");
      }
    }
    const ctx = validate(context, input, "INVALID_CONTEXT");
    for (const list of Object.values(ctx.policy)) list.sort();
    const steps = checkGraph(doc.steps, ctx);
    return {
      ok: true,
      snapshot: canonical({ ...doc, ...ctx, steps }) as WorkflowSnapshot,
    };
  } catch (err) {
    if (err instanceof Diagnostic)
      return { ok: false, error: { code: err.code, path: err.path } };
    return { ok: false, error: { code: "INVALID_YAML", path: "" } };
  }
}
