import { z } from "zod";

export const slug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
export const uuid = z.guid();
export const idempotencyKey = z.string().regex(/^[!-~]{1,128}$/);
export const page = z.strictObject({
  limit: z.number().int().min(1).max(100).default(20),
  after: uuid.optional(),
});
const url = z
  .string()
  .regex(
    /^(?!.*\.git$)https:\/\/[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(\/[^/?#\s]+)+$/,
  )
  .refine((value) => !value.includes("\0"));
const text = z
  .string()
  .regex(/\S/)
  .refine((value) => !value.includes("\0"))
  .nullable();
const project = z.strictObject({ slug });
const repository = z.strictObject({ canonicalUrl: url });
const task = z.strictObject({
  key: z
    .string()
    .regex(/^\S(?:[\s\S]*\S)?$/)
    .refine((value) => !value.includes("\0")),
  title: text.optional(),
  description: text.optional(),
});
const configuration = z.strictObject({ defaultRepositoryId: uuid.nullable() });
const Project = project.extend({ id: uuid });
const Repository = repository.extend({ id: uuid });
const Task = task.required().extend({ id: uuid, projectId: uuid });
const list = <Schema extends z.ZodType>(schema: Schema) =>
  z.strictObject({ items: z.array(schema), nextCursor: uuid.nullable() });
const p = "/projects/:projectId",
  r = "/repositories/:repositoryId",
  t = `${p}/tasks/:taskId`;
export const linearComment = z.strictObject({
  id: uuid,
  parentId: uuid.nullable(),
  authorId: uuid.nullable(),
  authorName: z.string().nullable(),
  createdAt: z.iso.datetime(),
  body: z.string(),
});
export const linearMapping = z.strictObject({ linearProjectId: uuid });
export const linearImport = z.strictObject({
  issueId: z.union([uuid, z.string().regex(/^[A-Za-z][A-Za-z0-9]*-[1-9][0-9]*$/)]),
});
export const catalog = {
  configureLinear: ["PUT", `${p}/linear`, linearMapping, null],
  disconnectLinear: ["DELETE", `${p}/linear`, null, null],
  importLinear: ["POST", `${p}/linear/imports`, linearImport, Task],
  linearComments: ["GET", `${t}/linear/comments`, null, list(linearComment)],
  projects: ["GET", "/projects", null, list(Project)],
  project: ["GET", p, null, Project],
  createProject: ["POST", "/projects", project, Project],
  renameProject: ["PATCH", p, project, Project],
  deleteProject: ["DELETE", p, null, null],
  repositories: ["GET", "/repositories", null, list(Repository)],
  repository: ["GET", r, null, Repository],
  createRepository: ["POST", "/repositories", repository, Repository],
  editRepository: ["PATCH", r, repository, Repository],
  deleteRepository: ["DELETE", r, null, null],
  links: ["GET", `${p}/repositories`, null, list(Repository)],
  link: ["PUT", p + r, null, null],
  unlink: ["DELETE", p + r, null, null],
  configuration: ["GET", `${p}/configuration`, null, configuration],
  configure: ["PUT", `${p}/configuration`, configuration, configuration],
  tasks: ["GET", `${p}/tasks`, null, list(Task)],
  task: ["GET", t, null, Task],
  createTask: ["POST", `${p}/tasks`, task, Task],
  editTask: [
    "PATCH",
    t,
    task
      .partial()
      .refine((data) => Object.keys(data).length > 0)
      .meta({ minProperties: 1 }),
    Task,
  ],
  deleteTask: ["DELETE", t, null, null],
} as const;
export type Operation = keyof typeof catalog;
export const operations = Object.keys(catalog) as Operation[];
export const paginated = new Set<Operation>(["projects", "repositories", "links", "tasks", "linearComments"]);
export const prefix = "/api/organizations/:slug";
export const actionFor = (op: Operation) =>
  catalog[op][0] === "GET"
    ? "read"
    : op === "createTask" || op === "editTask" || op === "importLinear"
      ? "execute"
      : "administer";
