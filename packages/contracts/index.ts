import { z } from "zod";

export const appName = z.enum([
  "api",
  "web",
  "cli",
  "workflow-worker",
  "runner",
]);

export { adapterId } from "./adapter-id.js";
export const capabilities = z.array(
  z.enum(["approval", "interrupt", "resume"]),
);
export type Capability = z.infer<typeof capabilities>[number];

export type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "approval_requested"; requestId: string; action: string }
  | { type: "tool_started"; itemId: string; tool: string }
  | {
      type: "tool_completed";
      itemId: string;
      tool: string;
      status: "completed" | "failed" | "declined";
    }
  | { type: "completed" }
  | { type: "failed"; code: string }
  | { type: "cancelled" };

export interface AgentSession {
  readonly id: string;
  prompt(text: string): AsyncIterable<AgentEvent>;
  dispose(): Promise<void>;
  interrupt?(): Promise<void>;
  respond?(requestId: string, decision: "accept" | "decline"): Promise<void>;
}

export interface AgentAdapter {
  readonly id: string;
  readonly capabilities: readonly Capability[];
  open(): Promise<AgentSession>;
  resume?(sessionId: string): Promise<AgentSession>;
}

export * from "./catalog.js";

export { compileWorkflow, type WorkflowSnapshot } from "./workflow.js";

export const sandboxRequest = z
  .object({
    organizationId: z.uuid(),
    runId: z.uuid(),
    stepId: z.uuid(),
    attemptId: z.uuid(),
    repositoryId: z.uuid(),
    canonicalUrl: z.string(),
    baseSha: z.string(),
    mode: z.enum(["clone", "worktree"]).optional(),
  })
  .strict();
export type SandboxRequest = z.infer<typeof sandboxRequest>;
declare const sandboxId: unique symbol;
export type SandboxHandle = { readonly [sandboxId]: true };
export interface SandboxProvider {
  provision(
    request: SandboxRequest,
  ): Promise<{ handle: SandboxHandle; baseSha: string; branch: string }>;
  exec(handle: SandboxHandle, argv: readonly string[]): Promise<{ exitCode: number }>;
  checkpoint(
    handle: SandboxHandle,
  ): Promise<{ baseSha: string; headSha: string; branch: string | null; dirty: boolean }>;
  destroy(handle: SandboxHandle): Promise<void>;
}
