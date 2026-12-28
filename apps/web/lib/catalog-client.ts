import { catalog, prefix, uuid } from "@forge/contracts";
import type { z } from "zod";

export class RequestError extends Error {
  constructor(
    readonly status: number,
  ) {
    super(String(status));
  }
}

export async function catalogRequest<S extends z.ZodType>(
  slug: string,
  path: string,
  schema: S,
  signal?: AbortSignal,
): Promise<z.infer<S>> {
  const response = await fetch(`${prefix.replace(":slug", encodeURIComponent(slug))}${path}`, {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new RequestError(response.status);
  return schema.parse(await response.json());
}

export const schemas = {
  projects: catalog.projects[3],
  project: catalog.project[3],
  tasks: catalog.tasks[3],
  task: catalog.task[3],
  configuration: catalog.configuration[3],
  repositories: catalog.links[3],
  uuid,
};
