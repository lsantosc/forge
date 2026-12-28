import { uuid, type linearComment } from "@forge/contracts";
import { z } from "zod";
import { CatalogError } from "./catalog.js";

export type LinearFetch = (url: string, init: RequestInit) => Promise<Response>;
const projectQuery = `query ForgeProject($id:String!){
 organization { id }
 project(id:$id){ id }
}`;
const issueQuery = `query ForgeIssue($id:String!, $after:String){
 organization { id }
 issue(id:$id){
  id identifier title description project { id }
  comments(first:50, after:$after){
   nodes { id parentId body createdAt user { id name } externalUser { id name } }
   pageInfo { hasNextPage endCursor }
  }
 }
}`;
const text = z.string().refine((s) => !s.includes("\0"));
const remoteId = uuid.toLowerCase();
const entity = z.object({ id: remoteId });
const author = entity.extend({ name: text });
const issuePage = entity.extend({
  identifier: text.regex(/^\S+$/),
  title: text.regex(/\S/),
  description: text.nullable(),
  project: entity.nullable(),
  comments: z.object({
    nodes: z.array(
      entity.extend({
        parentId: remoteId.nullable(),
        body: text,
        createdAt: z.iso.datetime({ offset: true }),
        user: author.nullable(),
        externalUser: author.nullish(),
      }),
    ),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  }),
});
const envelope = z.object({
  errors: z
    .array(
      z.object({
        message: z.string().optional(),
        extensions: z
          .object({ code: z.string().optional(), type: z.string().optional() })
          .optional(),
      }),
    )
    .optional(),
  data: z
    .object({
      organization: entity,
      project: z.unknown().optional(),
      issue: z.unknown().optional(),
    })
    .optional()
    .nullable(),
});
const unavailable = () => new CatalogError(503, "linear_unavailable");
const invalid = () => new CatalogError(502, "linear_error");
const missing = () => new CatalogError(404, "not_found");

export async function readLinear(
  request: LinearFetch,
  key: string | undefined,
  workspace: string,
  project: string,
  issueId?: string,
) {
  if (!key?.trim()) throw unavailable();
  const authorization = key;
  const signal = AbortSignal.timeout(15000);
  async function query(document: string, variables: Record<string, string | null>) {
    let response: Response, raw: string;
    try {
      response = await request("https://api.linear.app/graphql", {
        method: "POST",
        redirect: "error",
        signal,
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ query: document, variables }),
      });
      raw = await response.text();
    } catch {
      throw unavailable();
    }
    if (response.status === 429 || response.status >= 500) throw unavailable();
    if (response.status === 404 || response.status === 403) throw missing();
    if (response.status === 401) throw invalid();
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw invalid();
    }
    const parsed = envelope.safeParse(value);
    if (!parsed.success) throw invalid();
    const { errors, data } = parsed.data;
    if (errors?.length) {
      if (data?.issue || data?.project) throw invalid();
      if (errors.some((e) => e.extensions?.code === "RATELIMITED")) throw unavailable();
      if (
        errors.some(
          (e) =>
            e.extensions?.type === "EntityNotFound" ||
            e.extensions?.code === "FORBIDDEN" ||
            e.extensions?.code === "NOT_FOUND" ||
            /^Entity not found: (Issue|Project)\b/i.test(e.message ?? ""),
        )
      )
        throw missing();
      throw invalid();
    }
    if (!response.ok || !data) throw invalid();
    if (data.organization.id !== workspace) throw missing();
    return data;
  }
  if (!issueId) {
    const { project: found } = await query(projectQuery, { id: project });
    if (found === null) throw missing();
    const parsed = entity.safeParse(found);
    if (!parsed.success) throw invalid();
    if (parsed.data.id !== project) throw missing();
    return null;
  }
  const comments = new Map<string, z.infer<typeof linearComment>>();
  const seen = new Set<string>();
  let after: string | null = null;
  let first: { id: string; key: string; title: string; description: string | null } | undefined;
  do {
    const { issue } = await query(issueQuery, { id: first?.id ?? issueId, after });
    if (issue === null) throw missing();
    const parsed = issuePage.safeParse(issue);
    if (!parsed.success) throw invalid();
    const item = parsed.data;
    if (item.project?.id !== project) throw missing();
    if (
      first
        ? item.id !== first.id
        : ![item.id, item.identifier.toLowerCase()].includes(issueId.toLowerCase())
    )
      throw invalid();
    first ??= {
      id: item.id,
      key: item.identifier,
      title: item.title,
      description: item.description?.trim() ? item.description : null,
    };
    for (const node of item.comments.nodes) {
      const user = node.user ?? node.externalUser;
      comments.set(node.id, {
        id: node.id,
        parentId: node.parentId,
        authorId: user?.id ?? null,
        authorName: user?.name ?? null,
        createdAt: new Date(node.createdAt).toISOString(),
        body: node.body,
      });
    }
    const info = item.comments.pageInfo;
    if (!info.hasNextPage) break;
    if (!info.endCursor || seen.has(info.endCursor)) throw invalid();
    after = info.endCursor;
    seen.add(after);
  } while (after !== null);
  const snapshot = {
    ...first,
    comments: [...comments.values()].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    ),
  };
  if (JSON.stringify(snapshot).includes(key)) throw invalid();
  return snapshot;
}
