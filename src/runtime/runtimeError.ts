import type { ProviderUsage } from "./types";

export type RuntimeErrorCode =
  | "cancelled"
  | "deadline"
  | "provider-network"
  | "provider-contract"
  | "authentication"
  | "billing"
  | "rate-limit"
  | "provider"
  | "capability"
  | "tool"
  | "emergency-stop"
  | "validation"
  | "context-exhausted"
  | "compaction-circuit-open"
  | "unsafe-compaction-boundary";

export class RuntimeError extends Error {
  providerUsage?: ProviderUsage;
  estimatedCostUsd?: number;

  constructor(
    readonly code: RuntimeErrorCode,
    message: string,
    readonly deadlinePhase?: "response-start" | "stream-idle"
  ) {
    super(message);
  }

  withProviderDiagnostics(usage: ProviderUsage, estimatedCostUsd?: number): this {
    this.providerUsage = usage;
    this.estimatedCostUsd = estimatedCostUsd;
    return this;
  }
}
