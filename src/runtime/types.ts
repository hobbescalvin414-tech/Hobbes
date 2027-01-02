import type { JsonObject, JsonValue } from "../shared/json";
import type { ContextMode } from "../shared/modelSettings";
import type { MemoryEvidence } from "./memoryEvidence";
import type { ProjectData } from "../domain/project";
import type { AuditLog, ContentRef, ContentReferenceStore, TraceSink } from "./persistence";
import type { Schema } from "./schema";

export type TextBlock = { type: "text"; text: string };
export type ProgressBlock = { type: "progress"; text: string };
export type ReasoningBlock = { type: "reasoning"; value: JsonValue };
export type ProviderOpaqueBlock = { type: "opaque"; value: JsonValue };
export type ToolCallBlock = {
  type: "tool_call";
  providerIndex?: number;
  callId?: string;
  toolName?: string;
  rawInput: string | JsonValue;
  parsedInput?: JsonValue;
  parseError?: { code: string; message: string };
  completeness: "complete" | "truncated" | "unknown";
};

export type AssistantContentBlock =
  | TextBlock
  | ProgressBlock
  | ReasoningBlock
  | ToolCallBlock
  | ProviderOpaqueBlock;

export type ProviderFinishReason = "stop" | "tool_calls" | "length" | "cancelled" | "error" | "unknown";
export type ProviderProvenance = { provider: string; model: string; responseId?: string };

export type CanonicalMessage =
  | { id: string; role: "system" | "user"; content: readonly TextBlock[] }
  | {
      id: string;
      role: "assistant";
      content: readonly AssistantContentBlock[];
      completeness: "complete" | "incomplete";
      stop: ProviderFinishReason;
      provider: ProviderProvenance;
    }
  | ToolResultMessage
  | { id: string; role: "context-summary"; content: readonly TextBlock[] };

export type ToolResultMessage = {
  id: string;
  role: "tool";
  callId: string;
  toolName: string;
  status: "ok" | "error" | "cancelled" | "rejected" | "skipped";
  content: readonly ({ type: "json"; value: JsonValue } | TextBlock)[];
};

export type ProviderUsageDelta = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
};

export type ProviderUsage = ProviderUsageDelta & { providerRequests: number };

export interface UsageAccumulator {
  addRequest(): void;
  addUsage(usage: ProviderUsageDelta): void;
  snapshot(): ProviderUsage;
}

export interface CostAccumulator {
  addUsd(amount: number): void;
  snapshotUsd(): number | undefined;
}

export type ProviderCapabilities = {
  nativeTools: boolean;
  toolChoice: ReadonlySet<"auto" | "required" | "specific" | "none">;
  toolChoiceFallback?: Readonly<Partial<Record<"required" | "specific", "auto">>>;
  strictJsonSchema: "unsupported" | "best-effort" | "enforced";
  parallelToolCalls: boolean;
  mixedTextAndToolBlocks: boolean;
  streamingToolArguments: boolean;
  nativeToolError: boolean;
  systemRole: "system" | "developer" | "separate";
  reasoningBlocks: boolean;
  promptCaching: boolean;
  responseResume: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  contextWindowSource?: "configured" | "provider-profile" | "provider-api";
  usage: {
    input: boolean;
    output: boolean;
    cacheRead: boolean;
    cacheWrite: boolean;
    cost: boolean;
  };
};

export type ProviderEvent =
  | { type: "response-start"; providerResponseId?: string }
  | { type: "block-start"; index: number; block: "text" | "reasoning" | "tool-call" | "opaque" }
  | { type: "text-delta"; index: number; text: string }
  | { type: "reasoning-delta"; index: number; value: JsonValue }
  | { type: "opaque-block"; index: number; value: JsonValue }
  | { type: "tool-call-start"; index: number; providerIndex?: number; callId?: string; toolName?: string }
  | { type: "tool-arguments-delta"; index: number; raw: string }
  | { type: "block-end"; index: number }
  | { type: "usage"; usage: ProviderUsageDelta }
  | { type: "response-end"; finishReason: ProviderFinishReason }
  | { type: "transport-error"; error: { code: string; message: string; retryable: boolean } };

export type ProviderProgress =
  | { phase: "waiting"; elapsedMs: number }
  | { phase: "reasoning" | "responding" | "completed"; elapsedMs: number; chunks: number; frames: number };

export type ProviderToolDefinition = {
  name: string;
  description: string;
  inputSchema: JsonObject;
};

export type CanonicalRequest = {
  invocationId: string;
  requestId: string;
  model: string;
  messages: readonly CanonicalMessage[];
  tools: readonly ProviderToolDefinition[];
  primaryTerminal: ProviderToolDefinition;
  toolChoice: "auto" | "required" | { specific: string };
  maxOutputTokens: number;
};

export interface ProviderAdapter {
  readonly id: string;
  readonly model: string;
  capabilities(model: string): ProviderCapabilities;
  stream(request: CanonicalRequest, context: ProviderCallContext): AsyncIterable<ProviderEvent>;
  countTokens(request: CanonicalRequest): Promise<{
    inputTokens: number;
    source?: "provider" | "provider-usage-plus-delta" | "estimate";
  }>;
  invalidateTokenCount?(invocationId: string): void;
}

export type ProviderCallContext = {
  invocationId: string;
  requestId: string;
  attempt: number;
  signal: AbortSignal;
  resolvedCapabilities: ProviderCapabilities;
  usage: UsageAccumulator;
  cost: CostAccumulator;
  onText?: (text:string)=>void;
  onProgress?: (progress: ProviderProgress) => void;
};

export type ProjectContext = {
  projectId: string;
  currentDocumentId: string;
  currentDocumentRevision: number;
  structureRevision?: number;
  snapshot?: ProjectData;
};

export type SourceVersion = {
  source: string;
  id: string;
  revision: number;
};

export type EvidenceRecord = {
  id: string;
  invocationId: string;
  source: { kind: string; id: string };
  revisions: readonly SourceVersion[];
  authority: AuthorityClass;
  visibility: "model-visible" | "application-only";
  contentRef: ContentRef;
  contentHash: string;
};

export type AuthorityClass = "library" | "author-profile" | "writing-history" | "current-author" | "author-story-info" | "manuscript" | "author-annotation" | "project-memory" | "ai-inference";

export type ContextContribution = {
  kind: string;
  content: JsonValue;
  authority: AuthorityClass;
  sourceVersions?: readonly SourceVersion[];
};

export type ContextAssemblyContext = {
  providerContextWindow: number;
  reservedOutputTokens: number;
};

export interface ContextContributor {
  readonly id: string;
  readonly version: string;
  readonly activity?: { key: string; resourceType?: string };
  contribute(input: unknown, project: ProjectContext, context?: ContextAssemblyContext): Promise<readonly ContextContribution[]>;
}

export type ContextPage<T extends JsonValue = JsonValue> = {
  items: T[];
  nextCursor?: string;
  complete: boolean;
  truncated: boolean;
  sourceVersions: SourceVersion[];
  estimatedTokens: number;
};

export type AccessScope =
  | "library:read"
  | "profile:read"
  | "history:read"
  | "manuscript:read"
  | "author-annotations:read"
  | "project-memory:read"
  | "project-memory:write"
  | "reader:read"
  | "graph:read"
  | "graph:write"
  | "story-info:read"
  | "runtime-content:read"
  | "application-action:request";

export type ToolContext = {
  memoryEvidence?: MemoryEvidence;
  invocationId: string;
  requestId: string;
  signal: AbortSignal;
  deadline: number;
  project: ProjectContext;
};

export interface ToolDefinition<Input, Output> {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly input: Schema<Input>;
  readonly output: Schema<Output>;
  readonly access: readonly AccessScope[];
  readonly effect: "none" | "local-transient" | "external-transient" | "external-durable" | "local-durable";
  readonly authority: "observe" | "suggest" | "request-application-action";
  readonly approval: "never" | "task-grant" | "per-call" | "explicit-author-confirmation";
  readonly parallelSafety: "parallel-safe" | "sequential";
  readonly idempotency: "idempotent" | "idempotent-with-key" | "non-idempotent";
  readonly repeatability: "repeatable" | "cursor-repeatable" | "single-use-by-domain";
  readonly activity?: { key: string; resourceType?: string };
  evidenceAuthority?(output: Output): AuthorityClass;
  validate?(input: Input, context: ToolContext): Promise<{ ok: true } | { ok: false; code: string; message: string; retryableByModel: boolean }>;
  run(input: Input, context: ToolContext): Promise<Output>;
}

export type ToolGrant = {
  toolName: string;
  access: readonly AccessScope[];
  allowedEffects: readonly ToolDefinition<unknown, unknown>["effect"][];
  approvalOverride?: ToolDefinition<unknown, unknown>["approval"];
};

export type PromptSection = { id: string; text: string };
export type TaskProfile<Input, Result> = {
  localContext?: readonly ContextContribution[];
  localTools?: readonly ToolDefinition<unknown, unknown>[];
  onDelivered?: (messages: readonly CanonicalMessage[]) => void;
  checkEvidence?: (call:ToolCallBlock)=>string|undefined;
  id: string;
  version: string;
  input: Schema<Input>;
  objective: string;
  instructions: readonly PromptSection[];
  context: { contributors: readonly string[]; availableSources: readonly string[] };
  tools: readonly ToolGrant[];
  primaryTerminal: { name: string; description: string; input: Schema<Result> };
  providerRequirements: readonly string[];
  activityMappingKey: string;
  turns: {
    maxToolTurns: number;
    maxTerminalAttempts: number;
    proseResponse: "finalize";
  };
};

export type ExecutionJournalEvent = {
  eventId: string;
  invocationId: string;
  sequence: number;
  version: number;
  occurredAt: string;
  type: string;
  payload: JsonValue;
};

export interface ExecutionJournal {
  append(event: ExecutionJournalEvent): Promise<void>;
  read(invocationId: string): Promise<readonly ExecutionJournalEvent[]>;
}

export type RuntimeActivityEvent =
  | { type: "invocation/started"; invocationId: string }
  | { type: "context/preparing"; invocationId: string; activityKey?: string }
  | { type: "context/reducing"; invocationId: string }
  | { type: "context/compacting"; invocationId: string }
  | { type: "provider/requested"; invocationId: string; requestId: string }
  | ({ type: "provider/progress"; invocationId: string; requestId: string } & ProviderProgress)
  | { type: "tool/requested"; invocationId: string; callId: string; toolName: string; activityKey?: string; resourceScope?: string }
  | { type: "tool/completed"; invocationId: string; callId: string; toolName: string; outcome: ToolResultMessage["status"] }
  | { type: "protocol/repairing"; invocationId: string; category: string }
  | { type: "terminal/preparing"; invocationId: string; terminalName: string }
  | { type: "invocation/completed"; invocationId: string; status: "succeeded" | "cancelled" | "failed" | "emergency-stopped" };

export type RuntimeToolTrace = { callId: string; toolName: string; outcome: ToolResultMessage["status"] };
export type RuntimeDiagnosticError = { code: string; message: string };
export type RuntimeDiagnostics = {
  invocationId: string;
  provider: string;
  model: string;
  usage: ProviderUsage;
  estimatedCostUsd?: number;
  startedAt: string;
  finishedAt: string;
  toolTrace: readonly RuntimeToolTrace[];
  errors: readonly RuntimeDiagnosticError[];
  internalEvidence: readonly EvidenceRecord[];
  sourceVersions: readonly SourceVersion[];
};
export type RuntimeOutcome<Result> = { value: Result; diagnostics: RuntimeDiagnostics };

export interface RuntimeHandle<Result> {
  readonly invocationId: string;
  result: Promise<RuntimeOutcome<Result>>;
  subscribe(listener: (event: RuntimeActivityEvent) => void): () => void;
  cancel(reason?: string): void;
}

export type RuntimeComponents = {
  contextMode?: ContextMode;
  provider: ProviderAdapter;
  tools: readonly ToolDefinition<unknown, unknown>[];
  contextContributors?: readonly ContextContributor[];
  executionJournal: ExecutionJournal;
  contentReferenceStore?: ContentReferenceStore;
  auditLog?: AuditLog;
  traceSink?: TraceSink;
  ids?: { next(): string };
  clock?: { now(): number };
};
