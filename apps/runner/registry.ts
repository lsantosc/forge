import {
  adapterId,
  capabilities,
  type AgentAdapter,
  type Capability,
} from "@forge/contracts";

export class AgentError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export class AgentRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();

  register(adapter: AgentAdapter) {
    const { id } = adapter;
    if (
      !adapterId.safeParse(id).success ||
      !capabilities.safeParse(adapter.capabilities).success ||
      (adapter.capabilities.includes("resume") &&
        typeof adapter.resume !== "function")
    )
      throw new AgentError("invalid_request");
    if (this.adapters.has(id)) throw new AgentError("duplicate_adapter");
    this.adapters.set(id, adapter);
  }

  resolve(id: string, required: readonly Capability[] = []): AgentAdapter {
    if (
      !adapterId.safeParse(id).success ||
      !capabilities.safeParse(required).success
    )
      throw new AgentError("invalid_request");
    const adapter = this.adapters.get(id);
    if (!adapter) throw new AgentError("adapter_not_found");
    if (!required.every((c) => adapter.capabilities.includes(c)))
      throw new AgentError("unsupported_capability");
    return adapter;
  }
}
