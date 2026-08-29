export type AgentErrorKind =
  | "cancelled"
  | "deadline"
  | "budget"
  | "tool"
  | "validation"
  | "authentication"
  | "rate-limit"
  | "network"
  | "provider";

export class AgentError extends Error {
  providerRequests = 0;
  inputTokens = 0;
  outputTokens = 0;
  totalTokens = 0;

  constructor(
    readonly kind: AgentErrorKind,
    message: string,
    readonly retryable = false,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "AgentError";
  }

  withProviderUsage(providerRequests: number, inputTokens: number, outputTokens: number, totalTokens: number): this {
    this.providerRequests = providerRequests;
    this.inputTokens = inputTokens;
    this.outputTokens = outputTokens;
    this.totalTokens = totalTokens;
    return this;
  }
}

export function abortError(signal: AbortSignal): AgentError {
  const reason = signal.reason;
  if (reason instanceof AgentError) return reason;
  return new AgentError("cancelled", "Task was cancelled", false, reason instanceof Error ? { cause: reason } : undefined);
}
