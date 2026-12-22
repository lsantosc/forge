import { z } from "zod";
export const capabilities = z.array(z.enum(["approval", "interrupt", "resume"]));
const label = z.string().regex(/\S/);
export const sessionContext = z.strictObject({
  adapterId: label,
  adapterVersion: label,
  agentVersion: label,
  workspaceRef: label,
  capabilities,
});
export type SessionContext = z.infer<typeof sessionContext>;
const sequence = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .refine((v) => v.length < 19 || v <= "9223372036854775807");
export const historyPage = z.strictObject({
  limit: z.number().int().min(1).max(100).default(20),
  after: sequence.optional(),
});
const message = <R extends "user" | "assistant">(role: R) =>
  z.strictObject({ role: z.literal(role), text: z.string() });
const assistant = z.strictObject({ message: message("assistant").optional() });
const tool = z.strictObject({ itemId: label, tool: label });
const variant = <T extends string, D extends z.ZodType>(type: T, data: D) =>
  z.strictObject({ type: z.literal(type), data });
export const historyEvent = z.discriminatedUnion("type", [
  variant("prompt", z.strictObject({ message: message("user") })),
  variant("resumed", z.strictObject({ context: sessionContext })),
  variant("text_delta", z.null()),
  variant("unknown", z.null()),
  variant("tool_started", tool),
  variant("tool_completed", tool.extend({ status: z.enum(["completed", "failed", "declined"]) })),
  variant("approval_requested", z.strictObject({ requestId: label, action: label })),
  variant("completed", assistant.nullable()),
  variant("cancelled", assistant.nullable()),
  variant("failed", assistant.extend({ code: label })),
]);
export type HistoryEvent = z.infer<typeof historyEvent>;
export const historyResponse = z.strictObject({
  session: z.strictObject({ id: z.guid(), context: sessionContext.nullable() }),
  items: z.array(
    z.union(
      historyEvent.options.map((option) =>
        option.extend({ sequence, occurredAt: z.iso.datetime() }),
      ),
    ),
  ),
  nextCursor: sequence.nullable(),
});
