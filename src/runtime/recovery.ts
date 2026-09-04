import { createHash } from "node:crypto";
import type { JsonValue } from "../shared/json";
import type { ContentRef, ContentReferenceStore } from "./persistence";
import type { AuthorityClass, CanonicalMessage, CanonicalRequest, SourceVersion, ToolResultMessage } from "./types";

export type RuntimeLedger = {
  work: { modelTurns: number; successfulToolCalls: number; evidenceTokens: number };
  protocolRepair: { malformedCalls: number; invalidInputs: number; orphanRepairs: number };
  finalization: { attempts: number };
  provider: { requests: number; retries: number };
  context: { currentTokens: number; peakTokens: number; reducedTokens: number; compactions: number };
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
  countTokens(request: CanonicalRequest): Promise<{ inputTokens: number }>;
  nextId(): string;
  contextWindow: number;
  outputReserve: number;
  externalizeAboveTokens?: number;
  previewCharacters?: number;
  maxCompactionFailures?: number;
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
const DEFAULT_COMPACTION_FAILURES = 5;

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
    if (tokens <= capacity) return { request, events, tokens, compacted: false };

    const externalized = await this.externalize(request.invocationId, messages);
    messages = externalized.messages;
    events.push(...externalized.events);
    tokens = await this.measure({ ...request, messages });
    if (tokens <= capacity) {
      this.consecutiveCompactionFailures = 0;
      return { request: { ...request, messages }, events, tokens, compacted: false };
    }
    if (!completeToolRound) {
      throw new ContextRecoveryError("unsafe-compaction-boundary", "Context compaction requires a complete tool round");
    }
    if (this.consecutiveCompactionFailures >= (this.options.maxCompactionFailures ?? DEFAULT_COMPACTION_FAILURES)) {
      throw new ContextRecoveryError("compaction-circuit-open", "Context compaction circuit breaker is open");
    }

    const compacted = this.compact(messages);
    if (!compacted) {
      this.consecutiveCompactionFailures += 1;
      throw new ContextRecoveryError("context-exhausted", "No complete tool round is available for compaction");
    }
    messages = compacted.messages;
    events.push(compacted.event);
    tokens = await this.measure({ ...request, messages });
    if (tokens > capacity) {
      this.consecutiveCompactionFailures += 1;
      throw new ContextRecoveryError("context-exhausted", "Context remains above the Provider window after reduction and compaction");
    }
    this.consecutiveCompactionFailures = 0;
    this.ledger.context.compactions += 1;
    return { request: { ...request, messages }, events, tokens, compacted: true };
  }

  private async measure(request: CanonicalRequest): Promise<number> {
    const { inputTokens } = await this.options.countTokens(request);
    const previous = this.ledger.context.currentTokens;
    this.ledger.context.currentTokens = inputTokens;
    this.ledger.context.peakTokens = Math.max(this.ledger.context.peakTokens, inputTokens);
    if (inputTokens < previous) this.ledger.context.reducedTokens += previous - inputTokens;
    return inputTokens;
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
        retrievalInstruction: "Use a granted project read tool with a narrower range or cursor to retrieve the referenced source content.",
        authority: this.options.toolResultAuthority?.(message) ?? authorityFor(collectSourceVersions(message))
      };
      result.push({ ...message, content: [{ type: "json", value: payload as unknown as JsonValue }] });
      events.push({ type: "context/externalized", ref, messageId: message.id });
      events.push({ type: "context/reduced", messageId: message.id, removedTokens: Math.max(0, estimatedTokens - estimateTokens(JSON.stringify(payload))) });
    }
    return { messages: result, events };
  }

  private compact(messages: readonly CanonicalMessage[]): { messages: CanonicalMessage[]; event: ContextRecoveryEvent } | undefined {
    const removable = completeToolRounds(messages);
    if (removable.length === 0) return undefined;
    // Keep the newest complete round verbatim when an older round is available,
    // but a single completed round must still be compactable under physical
    // context pressure. The call and all of its results are always removed as
    // one unit, so compaction never creates an orphaned tool message.
    const roundsToCompact = removable.length === 1 ? removable : removable.slice(0, -1);
    const toRemove = roundsToCompact.flatMap((round) => round.indexes);
    const removed = toRemove.map((index) => messages[index]);
    const removedIds = removed.map((message) => message.id);
    const summaryId = this.options.nextId();
    const summary: CanonicalMessage = {
      id: summaryId,
      role: "context-summary",
      content: [{
        type: "text",
        text: JSON.stringify({
          kind: "runtime-continuation",
          objective: objectiveText(messages),
          completedToolRounds: summarizeRounds(removed, this.options.toolResultAuthority),
          sourceVersions: collectSourceVersionsFromMessages(removed),
          remainingWork: "Continue the declared task and finish only through its primary terminal action."
        })
      }]
    };
    const insertion = Math.min(...toRemove);
    const removeSet = new Set(toRemove);
    const next = messages.filter((_, index) => !removeSet.has(index));
    next.splice(insertion, 0, summary);
    return { messages: next, event: { type: "context/compacted", removedMessageIds: removedIds, summaryMessageId: summaryId } };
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

function collectSourceVersionsFromMessages(messages: readonly CanonicalMessage[]): readonly SourceVersion[] {
  const versions: SourceVersion[] = [];
  for (const message of messages) {
    if (message.role !== "tool") continue;
    for (const version of collectSourceVersions(message)) {
      if (!versions.some((item) => item.source === version.source && item.id === version.id && item.revision === version.revision)) {
        versions.push(version);
      }
    }
  }
  return versions;
}

function completeToolRounds(messages: readonly CanonicalMessage[]): { indexes: number[] }[] {
  const rounds: { indexes: number[] }[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const calls = message.content.filter((block) => block.type === "tool_call");
    if (calls.length === 0 || calls.some((call) => !call.callId)) continue;
    const callIds = new Set(calls.map((call) => call.callId!));
    const indexes = [index];
    for (let cursor = index + 1; cursor < messages.length && callIds.size > 0; cursor += 1) {
      const candidate = messages[cursor];
      if (candidate.role === "assistant") break;
      if (candidate.role === "tool" && callIds.delete(candidate.callId)) indexes.push(cursor);
    }
    if (callIds.size === 0) rounds.push({ indexes });
  }
  return rounds;
}

function summarizeRounds(
  messages: readonly CanonicalMessage[],
  resolveAuthority?: (message: ToolResultMessage) => AuthorityClass | "invocation-local"
): JsonValue {
  const calls = new Map<string, { toolName?: string; inputPreview: string }>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type !== "tool_call" || !block.callId) continue;
      calls.set(block.callId, {
        toolName: block.toolName,
        inputPreview: boundedPreview(block.parsedInput ?? block.rawInput)
      });
    }
  }
  return messages
    .filter((message): message is ToolResultMessage => message.role === "tool")
    .map((message) => {
      const call = calls.get(message.callId);
      const sourceVersions = collectSourceVersions(message);
      const externalized = message.content.flatMap((block) => {
        if (block.type !== "json" || !isObject(block.value) || !isObject(block.value.contentRef)) return [];
        const id = typeof block.value.contentRef.id === "string" ? block.value.contentRef.id : undefined;
        const instruction = typeof block.value.retrievalInstruction === "string" ? block.value.retrievalInstruction : undefined;
        return id ? [{ contentRefId: id, retrievalInstruction: instruction ?? "Use a narrower project read to recover source detail." }] : [];
      });
      return {
        callId: message.callId,
        toolName: call?.toolName ?? message.toolName,
        inputPreview: call?.inputPreview ?? "",
        status: message.status,
        resultPreview: boundedPreview(message.content),
        resultHash: createHash("sha256").update(JSON.stringify(message.content)).digest("hex"),
        sourceVersions: [...sourceVersions],
        authority: resolveAuthority?.(message) ?? authorityFor(sourceVersions),
        contentRefs: externalized
      };
    });
}

function boundedPreview(value: unknown): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return serialized.length <= 800 ? serialized : `${serialized.slice(0, 800)}…`;
}

function authorityFor(versions: readonly SourceVersion[]): AuthorityClass | "invocation-local" {
  if (versions.some((item) => item.source === "author-annotations")) return "author-annotation";
  if (versions.some((item) => item.source.startsWith("project-memory"))) return "project-memory";
  return versions.length > 0 ? "manuscript" : "invocation-local";
}

function objectiveText(messages: readonly CanonicalMessage[]): string {
  const system = messages.find((message) => message.role === "system");
  if (!system || system.role !== "system") return "";
  return system.content.map((block) => block.text).join("\n");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
