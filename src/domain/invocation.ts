import type { AgentErrorKind } from "../agent/AgentError";

export type InvocationStatus = "succeeded" | "cancelled" | "deadline" | "failed";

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
  startedAt: string;
  finishedAt: string;
};

export interface InvocationSink {
  recordInvocation(record: InvocationRecord): void;
}
