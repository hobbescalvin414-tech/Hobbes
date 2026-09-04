import { createHash } from "node:crypto";
import type { JsonValue } from "../shared/json";
import {
  applySemanticCompaction,
  buildContextCompactionCandidate,
  CONTEXT_COMPACTION_PROMPT,
  type SemanticCompactor
} from "./contextCompaction";
import type { ContentRef, ContentReferenceStore } from "./persistence";
import type { AuthorityClass, CanonicalMessage, CanonicalRequest, SourceVersion, ToolResultMessage } from "./types";

export type RuntimeLedger = {
  work: { modelTurns: number; successfulToolCalls: number; evidenceTokens: number };
  protocolRepair: { malformedCalls: number; invalidInputs: number; orphanRepairs: number };
  finalization: { attempts: number };
  provider: { requests: number; retries: number };
  context: {
    currentTokens: number;
    peakTokens: number;
    reducedTokens: number;
    compactions: number;
    measurementSource?: "provider" | "provider-usage-plus-delta" | "estimate";
  };
  resource: { wallMs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number };
  progress: { repeatedRequestFingerprints: number; repeatedResultHashes: number; turnsWithoutNewEvidence: number };
  hardFuse: { transitions: number };
};

export type ContextRecoveryEvent =
  | { type: "context/externalized"; ref: ContentRef; messageId: string }
  | { type: "context/reduced"; messageId: string; removedTokens: number }
  | { type: "context/compacted"; removedMessageIds: readonly string[]; summaryMessageId: string };

export type ContextRecoveryResult = {
  request: CanonicalRequest;
  events: readonly ContextRecoveryEvent[];
  tokens: number;
  compacted: boolean;
};

export class ContextRecoveryError extends Error {
  constructor(
    readonly code: "unsafe-compaction-boundary" | "context-exhausted" | "compaction-circuit-open",
    message: string
  ) {
    super(message);
  }
}

type ContextRecoveryOptions = {
  contentStore: ContentReferenceStore;
  countTokens(request: CanonicalRequest): Promise<{
    inputTokens: number;
    source?: "provider" | "provider-usage-plus-delta" | "estimate";
  }>;
  nextId(): string;
  contextWindow: number;
  outputReserve: number;
  externalizeAboveTokens?: number;
  previewCharacters?: number;
  maxCompactionFailures?: number;
  compactionThresholdRatio?: number;
  compactContext?: SemanticCompactor;
  beforeSemanticCompaction?(messages: readonly CanonicalMessage[]): Promise<void>;
  shouldAbortCompactionFailure?(cause: unknown): boolean;
  evidenceIds?(message: CanonicalMessage): readonly string[];
  toolResultAuthority?(message: ToolResultMessage): AuthorityClass | "invocation-local";
};

type ExternalizedPayload = {
  contentRef: ContentRef;
  preview: string;
  sourceVersions: readonly SourceVersion[];
  originalEstimatedTokens: number;
  originalSha256: string;
  retrievalInstruction: string;
  authority: AuthorityClass | "invocation-local";
};

const DEFAULT_EXTERNALIZE_TOKENS = 2_000;
const DEFAULT_PREVIEW_CHARACTERS = 2_000;
const DEFAULT_COMPACTION_FAILURES = 3;
const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.9;

export function createRuntimeLedger(): RuntimeLedger {
  return {
    work: { modelTurns: 0, successfulToolCalls: 0, evidenceTokens: 0 },
    protocolRepair: { malformedCalls: 0, invalidInputs: 0, orphanRepairs: 0 },
    finalization: { attempts: 0 },
    provider: { requests: 0, retries: 0 },
    context: { currentTokens: 0, peakTokens: 0, reducedTokens: 0, compactions: 0 },
    resource: { wallMs: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
    progress: { repeatedRequestFingerprints: 0, repeatedResultHashes: 0, turnsWithoutNewEvidence: 0 },
    hardFuse: { transitions: 0 }
  };
}

export class ContextRecovery {
  readonly ledger = createRuntimeLedger();
  private consecutiveCompactionFailures = 0;

  constructor(private readonly options: ContextRecoveryOptions) {}

  async prepare(request: CanonicalRequest, completeToolRound: boolean): Promise<ContextRecoveryResult> {
    const events: ContextRecoveryEvent[] = [];
    let messages = [...request.messages];
    let tokens = await this.measure({ ...request, messages });
    const capacity = this.options.contextWindow - this.options.outputReserve;
    const semanticCompaction = this.options.compactContext;
    const configuredRatio = this.options.compactionThresholdRatio ?? DEFAULT_COMPACTION_THRESHOLD_RATIO;
    const thresholdRatio = configuredRatio > 0 && configuredRatio <= 1
      ? configuredRatio
      : DEFAULT_COMPACTION_THRESHOLD_RATIO;
    const threshold = Math.floor(capacity * thresholdRatio);
    const needsRecovery = (value: number): boolean => semanticCompaction ? value >= threshold : value > capacity;
    if (!needsRecovery(tokens)) {
      this.consecutiveCompactionFailures = 0;
      return { request, events, tokens, compacted: false };
    }

    let externalized;
    try {
      externalized = await this.externalize(request.invocationId, messages);
    } catch (cause) {
      if (tokens <= capacity) return { request, events, tokens, compacted: false };
      throw new ContextRecoveryError(
        "context-exhausted",
        cause instanceof Error ? `Context externalization failed: ${cause.message}` : "Context externalization failed"
      );
    }
    messages = externalized.messages;
    events.push(...externalized.events);
    tokens = await this.measure({ ...request, messages });
    if (!needsRecovery(tokens)) {
      this.consecutiveCompactionFailures = 0;
      return { request: { ...request, messages }, events, tokens, compacted: false };
    }
    if (!completeToolRound) {
      if (tokens <= capacity) return { request: { ...request, messages }, events, tokens, compacted: false };
      throw new ContextRecoveryError("unsafe-compaction-boundary", "Context compaction requires a complete tool round");
    }
    if (this.consecutiveCompactionFailures >= (this.options.maxCompactionFailures ?? DEFAULT_COMPACTION_FAILURES)) {
      if (tokens <= capacity) return { request: { ...request, messages }, events, tokens, compacted: false };
      throw new ContextRecoveryError("compaction-circuit-open", "Context compaction circuit breaker is open");
    }
    if (!semanticCompaction) {
      if (tokens <= capacity) return { request: { ...request, messages }, events, tokens, compacted: false };
      throw new ContextRecoveryError("context-exhausted", "Semantic context compaction is unavailable");
    }

    let candidate = buildContextCompactionCandidate({
      messages,
      primaryTerminal: request.primaryTerminal.name,
      includeNewestRound: tokens > capacity,
      toolResultAuthority: this.options.toolResultAuthority,
      evidenceIds: this.options.evidenceIds
    });
    if (!candidate) {
      if (tokens <= capacity) return { request: { ...request, messages }, events, tokens, compacted: false };
      this.consecutiveCompactionFailures += 1;
      throw new ContextRecoveryError("context-exhausted", "No complete tool round is available for compaction");
    }

    try {
      await this.options.beforeSemanticCompaction?.(candidate.removedMessages);
      candidate = buildContextCompactionCandidate({
        messages,
        primaryTerminal: request.primaryTerminal.name,
        includeNewestRound: tokens > capacity,
        toolResultAuthority: this.options.toolResultAuthority,
        evidenceIds: this.options.evidenceIds
      }) ?? candidate;
      const summaryId = this.options.nextId();
      const summary = await semanticCompaction({
        invocationId: request.invocationId,
        prompt: CONTEXT_COMPACTION_PROMPT,
        messages: candidate.removedMessages,
        manifest: candidate.manifest
      });
      const compactedMessages = applySemanticCompaction(messages, candidate, summaryId, summary.summary);
      const compactedMeasurement = await this.options.countTokens({ ...request, messages: compactedMessages });
      const compactedTokens = compactedMeasurement.inputTokens;
      const target = tokens > capacity ? capacity : threshold - 1;
      if (compactedTokens > target) {
        throw new ContextRecoveryError("context-exhausted", "Context remains above the Provider window after reduction and compaction");
      }
      this.recordMeasurement(compactedTokens, compactedMeasurement.source);
      messages = compactedMessages;
      tokens = compactedTokens;
      events.push({
        type: "context/compacted",
        removedMessageIds: candidate.manifest.removedMessageIds,
        summaryMessageId: summaryId
      });
    } catch (cause) {
      this.consecutiveCompactionFailures += 1;
      if (this.options.shouldAbortCompactionFailure?.(cause)) throw cause;
      if (tokens <= capacity) return { request: { ...request, messages }, events, tokens, compacted: false };
      if (cause instanceof ContextRecoveryError) throw cause;
      throw new ContextRecoveryError(
        "context-exhausted",
        cause instanceof Error ? `Context compaction failed: ${cause.message}` : "Context compaction failed"
      );
    }
    this.consecutiveCompactionFailures = 0;
    this.ledger.context.compactions += 1;
    return { request: { ...request, messages }, events, tokens, compacted: true };
  }

  private async measure(request: CanonicalRequest): Promise<number> {
    const { inputTokens, source } = await this.options.countTokens(request);
    this.recordMeasurement(inputTokens, source);
    return inputTokens;
  }

  private recordMeasurement(
    inputTokens: number,
    source?: "provider" | "provider-usage-plus-delta" | "estimate"
  ): void {
    const previous = this.ledger.context.currentTokens;
    this.ledger.context.currentTokens = inputTokens;
    this.ledger.context.peakTokens = Math.max(this.ledger.context.peakTokens, inputTokens);
    if (inputTokens < previous) this.ledger.context.reducedTokens += previous - inputTokens;
    if (source) this.ledger.context.measurementSource = source;
  }

  private async externalize(
    invocationId: string,
    messages: readonly CanonicalMessage[]
  ): Promise<{ messages: CanonicalMessage[]; events: ContextRecoveryEvent[] }> {
    const threshold = this.options.externalizeAboveTokens ?? DEFAULT_EXTERNALIZE_TOKENS;
    const result: CanonicalMessage[] = [];
    const events: ContextRecoveryEvent[] = [];
    for (const message of messages) {
      if (message.role !== "tool" || message.status !== "ok") {
        result.push(message);
        continue;
      }
      const serialized = JSON.stringify(message.content);
      const estimatedTokens = estimateTokens(serialized);
      if (estimatedTokens <= threshold || isExternalized(message)) {
        result.push(message);
        continue;
      }
      const ref = await this.options.contentStore.writeContent(invocationId, serialized, {
        mediaType: "application/json",
        storageClass: "ephemeral"
      });
      const payload: ExternalizedPayload = {
        contentRef: ref,
        preview: serialized.slice(0, this.options.previewCharacters ?? DEFAULT_PREVIEW_CHARACTERS),
        sourceVersions: collectSourceVersions(message),
        originalEstimatedTokens: estimatedTokens,
        originalSha256: createHash("sha256").update(serialized).digest("hex"),
        retrievalInstruction: "使用已授权的项目读取工具，通过更窄的范围或游标重新读取对应来源内容。",
        authority: this.options.toolResultAuthority?.(message) ?? authorityFor(collectSourceVersions(message))
      };
      result.push({ ...message, content: [{ type: "json", value: payload as unknown as JsonValue }] });
      events.push({ type: "context/externalized", ref, messageId: message.id });
      events.push({ type: "context/reduced", messageId: message.id, removedTokens: Math.max(0, estimatedTokens - estimateTokens(JSON.stringify(payload))) });
    }
    return { messages: result, events };
  }

}

function estimateTokens(value: string): number {
  return Math.ceil([...value].length / 2);
}

function isExternalized(message: ToolResultMessage): boolean {
  return message.content.some((block) => block.type === "json" && isObject(block.value) && "contentRef" in block.value);
}

function collectSourceVersions(message: ToolResultMessage): readonly SourceVersion[] {
  const versions: SourceVersion[] = [];
  for (const block of message.content) {
    if (block.type !== "json" || !isObject(block.value)) continue;
    const candidate = block.value.sourceVersions;
    if (!Array.isArray(candidate)) continue;
    for (const item of candidate) {
      if (!isObject(item) || typeof item.source !== "string" || typeof item.id !== "string" || typeof item.revision !== "number") continue;
      if (!versions.some((version) => version.source === item.source && version.id === item.id && version.revision === item.revision)) {
        versions.push({ source: item.source, id: item.id, revision: item.revision });
      }
    }
  }
  return versions;
}

function authorityFor(versions: readonly SourceVersion[]): AuthorityClass | "invocation-local" {
  if (versions.some((item) => item.source === "author-annotations")) return "author-annotation";
  if (versions.some((item) => item.source.startsWith("project-memory"))) return "project-memory";
  return versions.length > 0 ? "manuscript" : "invocation-local";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
