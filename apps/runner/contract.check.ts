import type { AgentEvent } from "@forge/contracts";

// @ts-expect-error A delta must carry text, including across package boundaries.
const invalidDelta: AgentEvent = { type: "text_delta" };
void invalidDelta;

// @ts-expect-error Tool completion must report its outcome.
const missingStatus: AgentEvent = { type: "tool_completed", itemId: "1", tool: "commandExecution" };
void missingStatus;
