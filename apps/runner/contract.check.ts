import type { AgentEvent } from "@forge/contracts";

// @ts-expect-error A delta must carry text, including across package boundaries.
const invalidDelta: AgentEvent = { type: "text_delta" };
void invalidDelta;
