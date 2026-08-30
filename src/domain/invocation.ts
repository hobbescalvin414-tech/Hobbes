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

export type InvocationStatus = "succeeded" | "cancelled" | "deadline" | "failed";

export type InvocationToolOutcome = "completed" | "succeeded" | "rejected" | "failed";

export type InvocationStep = {
  number: number;
  mode: "explore" | "complete";
  finishReason: string;
  toolCalls: { name: string; outcome: InvocationToolOutcome }[];
};

export type InvocationRecord = {
  id: string;
  projectId: string;
  taskId: string;
  taskVersion: number;
  promptVersion: string;
  schemaVersion: string;
  provider: string;
  model: string;
  loopCalls: number;
  providerRequests: number;
  toolNames: string[];
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  inputRevision?: number;
  status: InvocationStatus;
  errorKind?: AgentErrorKind;
  errorMessage?: string;
  trace: InvocationStep[];
  startedAt: string;
  finishedAt: string;
};

export interface InvocationSink {
  recordInvocation(record: InvocationRecord): void;
}
