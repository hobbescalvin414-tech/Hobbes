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
  constructor(
    readonly kind: AgentErrorKind,
    message: string,
    readonly retryable = false,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "AgentError";
  }
}

export function abortError(signal: AbortSignal): AgentError {
  const reason = signal.reason;
  if (reason instanceof AgentError) return reason;
  return new AgentError("cancelled", "Task was cancelled", false, reason instanceof Error ? { cause: reason } : undefined);
}
