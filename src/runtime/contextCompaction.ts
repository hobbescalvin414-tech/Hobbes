import { createHash } from "node:crypto";
import type { JsonObject } from "../shared/json";
import type { ContentRef } from "./persistence";
import type { AuthorityClass, CanonicalMessage, SourceVersion, ToolResultMessage } from "./types";

export const CONTEXT_COMPACTION_PROMPT = `你正在为同一次 Hobbes Invocation 压缩旧上下文。

只总结提供的完整历史轮次，不执行产品任务，不调用普通工具，不提出问题。准确保留任务目标、作者权威顺序、当前作者输入、已完成工作、未完成工作、工具调用及其结果语义、来源版本、Evidence 与 ContentRef 身份，以及主要结束工具必须单独调用的要求。

权威顺序是：当前明确的作者输入 > StoryInfo 与作者批注 > 当前正文证据 > Project Memory > AI 推断。摘要只是低权威的运行连续性记录，不是正文事实、作者事实或 Memory 事实，不得补造缺失信息。

继续原任务时，凡是需要最新或精确的正文、StoryInfo、作者批注、Memory、位置、原文措辞或完整工具结果，都必须使用已授权的读取工具重新读取；不得把摘要当成这些来源的替代品。`;

export type ContextCompactionToolResult = {
  resultMessageId: string;
  callId: string;
  toolName: string;
  inputPreview: string;
  status: ToolResultMessage["status"];
  resultPreview: string;
  resultHash: string;
  sourceVersions: readonly SourceVersion[];
  authority: AuthorityClass | "invocation-local";
  contentRefs: readonly ContextRefIdentity[];
  evidenceIds: readonly string[];
};

export type ContextRefIdentity = Pick<ContentRef, "id"> & Partial<Pick<ContentRef, "sha256" | "byteLength" | "mediaType">>;

export type ContextCompactionRound = {
  assistantMessageId: string;
  toolResults: readonly ContextCompactionToolResult[];
};

export type ContextCompactionManifest = {
  materialIndex?: JsonObject[];
  kind: "hobbes-context-compaction";
  objective: string;
  previousSummaryMessageIds: readonly string[];
  removedMessageIds: readonly string[];
  rounds: readonly ContextCompactionRound[];
  sourceVersions: readonly SourceVersion[];
  contentRefs: readonly ContextRefIdentity[];
  evidenceIds: readonly string[];
  primaryTerminal: string;
};

export type SemanticCompactionInput = {
  invocationId: string;
  prompt: string;
  messages: readonly CanonicalMessage[];
  manifest: ContextCompactionManifest;
};

export type SemanticCompactor = (
  input: SemanticCompactionInput
) => Promise<{ summary: string }>;

export type ContextCompactionCandidate = {
  insertionIndex: number;
  removedIndexes: readonly number[];
  removedMessages: readonly CanonicalMessage[];
  manifest: ContextCompactionManifest;
};

export function buildContextCompactionCandidate(input: {
  messages: readonly CanonicalMessage[];
  primaryTerminal: string;
  isRetainedBody?: (message: CanonicalMessage) => boolean;
  recoveryIndex?: (removed: ReadonlySet<string>) => JsonObject[] | undefined;
  toolResultAuthority?: (message: ToolResultMessage) => AuthorityClass | "invocation-local";
  evidenceIds?: (message: CanonicalMessage) => readonly string[];
}): ContextCompactionCandidate | undefined {
  const rounds = completeToolRounds(input.messages);
  // The last round contains results the task model has not received yet.
  // Even physical overflow must not summarize those results before delivery.
  const selected = rounds.slice(0, -1);
  const selectedIndexes = new Set(selected.flatMap((round) => round.indexes));
  // Only runtime-owned material messages are eligible. Never infer this from user text.
  const retained = input.messages.filter((message, index) => {
    if (!input.isRetainedBody?.(message)) return false;
    selectedIndexes.add(index);
    return true;
  });
  if (!selectedIndexes.size) return undefined;
  const previousSummaryIndexes = input.messages.flatMap((message, index) =>
    message.role === "context-summary" ? [index] : []
  );
  for (const index of previousSummaryIndexes) selectedIndexes.add(index);
  const removedIndexes = [...selectedIndexes].sort((left, right) => left - right);
  const removedMessages = removedIndexes.map((index) => input.messages[index]);
  const materialIndex = input.recoveryIndex?.(new Set(removedMessages.map(message => message.id)));
  const previousSummaryMessageIds = previousSummaryIndexes.map((index) => input.messages[index].id);
  const inherited = collectPreviousSummaryIdentity([...previousSummaryIndexes.map((index) => input.messages[index]), ...retained]);
  const manifestRounds = selected.map((round): ContextCompactionRound => {
    const assistant = input.messages[round.assistantIndex];
    if (assistant.role !== "assistant") throw new Error("压缩候选中的工具轮次缺少 assistant 消息");
    const calls = new Map(assistant.content.flatMap((block) =>
      block.type === "tool_call" && block.callId ? [[block.callId, block] as const] : []
    ));
    return {
      assistantMessageId: assistant.id,
      toolResults: round.resultIndexes.map((index) => {
        const result = input.messages[index];
        if (result.role !== "tool") throw new Error("压缩候选中的工具轮次缺少 tool result");
        const sourceVersions = collectSourceVersions(result);
        return {
          resultMessageId: result.id,
          callId: result.callId,
          toolName: result.toolName,
          inputPreview: boundedPreview(calls.get(result.callId)?.parsedInput ?? calls.get(result.callId)?.rawInput ?? ""),
          status: result.status,
          resultPreview: boundedPreview(result.content),
          resultHash: createHash("sha256").update(JSON.stringify(result.content)).digest("hex"),
          sourceVersions,
          authority: input.toolResultAuthority?.(result) ?? authorityFor(sourceVersions),
          contentRefs: collectContentRefs(result),
          evidenceIds: [...(input.evidenceIds?.(result) ?? [])]
        };
      })
    };
  });

  return {
    insertionIndex: removedIndexes[0],
    removedIndexes,
    removedMessages,
    manifest: {
      kind: "hobbes-context-compaction",
      ...(materialIndex ? { materialIndex } : {}),
      objective: objectiveText(input.messages),
      previousSummaryMessageIds,
      removedMessageIds: removedMessages.map((message) => message.id),
      rounds: manifestRounds,
      sourceVersions: uniqueSourceVersions([
        ...collectSourceVersionsFromMessages(removedMessages),
        ...inherited.sourceVersions
      ]),
      contentRefs: uniqueContentRefs([
        ...manifestRounds.flatMap((round) => round.toolResults.flatMap((result) => result.contentRefs)),
        ...inherited.contentRefs
      ]),
      evidenceIds: [...new Set([
        ...manifestRounds.flatMap((round) => round.toolResults.flatMap((result) => result.evidenceIds)),
        ...retained.flatMap(message => input.evidenceIds?.(message) ?? []),
        ...inherited.evidenceIds
      ])],
      primaryTerminal: input.primaryTerminal
    }
  };
}

export function applySemanticCompaction(
  messages: readonly CanonicalMessage[],
  candidate: ContextCompactionCandidate,
  summaryMessageId: string,
  summary: string
): CanonicalMessage[] {
  const normalized = summary.trim();
  if (!normalized) throw new Error("上下文压缩没有返回可用摘要");
  const removeSet = new Set(candidate.removedIndexes);
  const next = messages.filter((_, index) => !removeSet.has(index));
  const insertion = candidate.removedIndexes.filter((index) => index < candidate.insertionIndex).length;
  next.splice(candidate.insertionIndex - insertion, 0, {
    id: summaryMessageId,
    role: "context-summary",
    content: [{
      type: "text",
      text: JSON.stringify({
        ...candidate.manifest,
        authority: "ai-inference",
        summary: normalized,
        continuationRule: candidate.manifest.materialIndex
          ? "摘要只是推断。可按材料编号用 manage_context 展开当时的原文。核对最新状态请用获准的读取工具。"
          : "摘要只用于恢复工作连续性。完成任务所需的最新或精确来源必须通过已授权工具重新读取，不得把摘要当成正文事实、作者事实或 Memory 事实。"
      })
    }]
  });
  return next;
}

type CompleteToolRound = {
  assistantIndex: number;
  resultIndexes: number[];
  indexes: number[];
};

export function completeToolRounds(messages: readonly CanonicalMessage[]): CompleteToolRound[] {
  const rounds: CompleteToolRound[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const calls = message.content.filter((block) => block.type === "tool_call");
    if (message.completeness !== "complete" || calls.length === 0
      || calls.some((call) => !call.callId || call.completeness !== "complete")) continue;
    const callIds = calls.map((call) => call.callId!);
    if (new Set(callIds).size !== callIds.length) continue;

    const resultIndexes: number[] = [];
    for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
      const candidate = messages[cursor];
      if (candidate.role === "assistant") break;
      if (candidate.role === "tool") resultIndexes.push(cursor);
    }
    const results = resultIndexes.map((resultIndex) => messages[resultIndex]).filter(
      (candidate): candidate is ToolResultMessage => candidate.role === "tool"
    );
    if (results.length !== callIds.length) continue;
    if (results.some((result) => !callIds.includes(result.callId))) continue;
    if (callIds.some((callId) => results.filter((result) => result.callId === callId).length !== 1)) continue;
    rounds.push({ assistantIndex: index, resultIndexes, indexes: [index, ...resultIndexes] });
  }
  return rounds;
}

export function collectSourceVersions(message: ToolResultMessage): readonly SourceVersion[] {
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

function collectContentRefs(message: ToolResultMessage): ContextRefIdentity[] {
  const refs: ContextRefIdentity[] = [];
  for (const block of message.content) {
    if (block.type !== "json" || !isObject(block.value) || !isObject(block.value.contentRef)) continue;
    const ref = block.value.contentRef;
    if (typeof ref.id !== "string" || typeof ref.sha256 !== "string" || typeof ref.byteLength !== "number" || typeof ref.mediaType !== "string") continue;
    refs.push({ id: ref.id, sha256: ref.sha256, byteLength: ref.byteLength, mediaType: ref.mediaType });
  }
  return refs;
}

function collectPreviousSummaryIdentity(messages: readonly CanonicalMessage[]): {
  sourceVersions: SourceVersion[];
  contentRefs: ContextRefIdentity[];
  evidenceIds: string[];
} {
  const sourceVersions: SourceVersion[] = [];
  const contentRefs: ContextRefIdentity[] = [];
  const evidenceIds: string[] = [];
  for (const message of messages) {
    if (message.role !== "context-summary" && message.role !== "user") continue;
    for (const block of message.content) {
      try {
        collectIdentity(JSON.parse(block.text), sourceVersions, contentRefs, evidenceIds);
      } catch {
        // Older free-form summaries have no deterministic identity to inherit.
      }
    }
  }
  return {
    sourceVersions: uniqueSourceVersions(sourceVersions),
    contentRefs: uniqueContentRefs(contentRefs),
    evidenceIds: [...new Set(evidenceIds)]
  };
}

function collectIdentity(
  value: unknown,
  sourceVersions: SourceVersion[],
  contentRefs: ContextRefIdentity[],
  evidenceIds: string[]
): void {
  if (Array.isArray(value)) {
    for (const item of value) collectIdentity(item, sourceVersions, contentRefs, evidenceIds);
    return;
  }
  if (!isObject(value)) return;

  if (typeof value.source === "string" && typeof value.id === "string" && typeof value.revision === "number") {
    sourceVersions.push({ source: value.source, id: value.id, revision: value.revision });
  }
  if (typeof value.contentRefId === "string") contentRefs.push({ id: value.contentRefId });
  if (typeof value.id === "string" && typeof value.sha256 === "string"
    && typeof value.byteLength === "number" && typeof value.mediaType === "string") {
    contentRefs.push({ id: value.id, sha256: value.sha256, byteLength: value.byteLength, mediaType: value.mediaType });
  }
  if (Array.isArray(value.evidenceIds)) {
    for (const id of value.evidenceIds) if (typeof id === "string") evidenceIds.push(id);
  }
  for (const nested of Object.values(value)) collectIdentity(nested, sourceVersions, contentRefs, evidenceIds);
}

function uniqueSourceVersions(versions: readonly SourceVersion[]): SourceVersion[] {
  const result: SourceVersion[] = [];
  for (const version of versions) {
    if (!result.some((item) => item.source === version.source && item.id === version.id && item.revision === version.revision)) {
      result.push(version);
    }
  }
  return result;
}

function uniqueContentRefs(refs: readonly ContextRefIdentity[]): ContextRefIdentity[] {
  const result: ContextRefIdentity[] = [];
  for (const ref of refs) {
    const existing = result.find((item) => item.id === ref.id);
    if (!existing) {
      result.push(ref);
      continue;
    }
    if (!existing.sha256 && ref.sha256) Object.assign(existing, ref);
  }
  return result;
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

function boundedPreview(value: unknown): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return serialized.length <= 800 ? serialized : `${serialized.slice(0, 800)}…`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
