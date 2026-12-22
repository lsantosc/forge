import { z } from "zod";

export const appName = z.enum(["api", "web", "cli", "workflow-worker", "runner"]);
export * from "./catalog.js";
