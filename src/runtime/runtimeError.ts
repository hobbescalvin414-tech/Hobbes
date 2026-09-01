import type { ProviderUsage } from "./types";

export class RuntimeError extends Error {
  providerUsage?: ProviderUsage;
  estimatedCostUsd?: number;

  constructor(readonly code: "cancelled" | "provider-contract" | "tool" | "emergency-stop" | "validation" | "context-exhausted" | "compaction-circuit-open" | "unsafe-compaction-boundary", message: string) {
    super(message);
  }

  withProviderDiagnostics(usage: ProviderUsage, estimatedCostUsd?: number): this {
    this.providerUsage = usage;
    this.estimatedCostUsd = estimatedCostUsd;
    return this;
  }
}
