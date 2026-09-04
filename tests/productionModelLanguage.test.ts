import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MemoryService } from "../src/app/memory/MemoryService";
import { MemoryWorkspace } from "../src/app/memory/MemoryWorkspace";
import { MemoryStore } from "../src/storage/MemoryStore";
import { AgentRuntime } from "../src/runtime/runtime";
import { FakeProvider, toolCallEvents } from "../src/runtime/fakeProvider";
import { MemoryExecutionJournal } from "../src/runtime/journal";
import { defineSchema } from "../src/runtime/schema";
import { createMemoryTools } from "../src/runtime/memoryTools";
import { createProjectReadTools } from "../src/runtime/projectContext/readTools";
import { createStoreProjectReader } from "../src/runtime/projectContext/data";
import { memoryMaintenanceTask } from "../src/runtime/cruiseTasks";
import { stuckNoteTask, stuckQuestionTask } from "../src/runtime/stuckTasks";
import {
  applySemanticCompaction,
  buildContextCompactionCandidate,
  CONTEXT_COMPACTION_PROMPT
} from "../src/runtime/contextCompaction";
import { ContextRecovery } from "../src/runtime/recovery";
import { MODEL_TOOL_MESSAGES } from "../src/runtime/runtimeTools";
import type { CanonicalMessage, CanonicalRequest, TaskProfile, ToolContext } from "../src/runtime/types";

const allowedTechnicalWords = new Set([
  "ai", "base", "commit", "contentref", "deferred", "empty", "evidence", "failed", "hobbes", "id",
  "invocation", "json", "latest", "list", "markdown", "md", "memory", "memorystate", "no", "no-changes", "oldtext",
  "project", "provider", "read", "recovery", "replaceall", "runtime", "schema", "staged", "status", "storyinfo",
  "todo", "workspace"
]);

function expectChineseNaturalLanguage(text: string): void {
  expect(text).toMatch(/\p{Script=Han}/u);
  const words = text.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? [];
  const unexpected = words.filter((word) => {
    const normalized = word.toLowerCase();
    return !allowedTechnicalWords.has(normalized)
      && !normalized.includes("_")
      && !normalized.endsWith("-md");
  });
  expect(unexpected, `模型可见自然语言仍含未允许的英文：${text}`).toEqual([]);
}

describe("production model language", () => {
  it("keeps production task instructions and terminal descriptions in Chinese", () => {
    for (const task of [stuckQuestionTask, stuckNoteTask, memoryMaintenanceTask]) {
      expectChineseNaturalLanguage(task.objective);
      task.instructions.forEach((section) => expectChineseNaturalLanguage(section.text));
      expectChineseNaturalLanguage(task.primaryTerminal.description);
    }
  });

  it("keeps production tool descriptions in Chinese", () => {
    const store = new MemoryStore();
    const memory = new MemoryService(store);
    const tools = [
      ...createProjectReadTools(createStoreProjectReader(store)),
      ...createMemoryTools(memory)
    ];
    tools.forEach((tool) => expectChineseNaturalLanguage(tool.description));
  });

  it("keeps tool rejection, failure, cancellation, and skip feedback in Chinese", () => {
    Object.values(MODEL_TOOL_MESSAGES).forEach(expectChineseNaturalLanguage);
  });

  it("keeps the semantic compaction prompt in Chinese", () => {
    expectChineseNaturalLanguage(CONTEXT_COMPACTION_PROMPT);
  });

  it("keeps global completion repair and rejected-tool feedback in Chinese", async () => {
    const provider = new FakeProvider([
      [
        { type: "response-start" },
        { type: "block-start", index: 0, block: "text" },
        { type: "text-delta", index: 0, text: "继续处理" },
        { type: "block-end", index: 0 },
        { type: "response-end", finishReason: "stop" }
      ],
      toolCallEvents("unknown", "unknown_tool", {}),
      toolCallEvents("finish", "finish_language_test", {})
    ]);
    const empty = defineSchema("1", z.object({}).strict());
    const task: TaskProfile<Record<string, never>, Record<string, never>> = {
      id: "model-language-test",
      version: "1",
      input: empty,
      objective: "完成中文提示回归测试。",
      instructions: [],
      context: { contributors: [], availableSources: [] },
      tools: [],
      primaryTerminal: { name: "finish_language_test", description: "结束中文提示回归测试。", input: empty },
      providerRequirements: ["native-tools"],
      activityMappingKey: "test",
      turns: { maxToolTurns: 2, maxTerminalAttempts: 3, proseResponse: "finalize" }
    };
    const runtime = new AgentRuntime({ provider, tools: [], executionJournal: new MemoryExecutionJournal() });

    await runtime.start(task, {}, { projectId: "p", currentDocumentId: "d", currentDocumentRevision: 1 }).result;

    const systemBlock = provider.requests[0].messages[0].content[0];
    const repairText = provider.requests[1].messages.at(-1)?.content[0];
    const rejection = provider.requests[2].messages.find((message) => message.role === "tool");
    if (!systemBlock || systemBlock.type !== "text") throw new Error("缺少系统提示");
    expectChineseNaturalLanguage(systemBlock.text);
    expectChineseNaturalLanguage(provider.requests[0].primaryTerminal.description);
    if (!repairText || repairText.type !== "text") throw new Error("缺少结束修复提示");
    expectChineseNaturalLanguage(repairText.text);
    const rejectionBlock = rejection?.content.find((block) => block.type === "json");
    const rejectionMessage = rejectionBlock?.type === "json"
      ? (rejectionBlock.value as { error?: { message?: unknown } }).error?.message
      : undefined;
    if (typeof rejectionMessage !== "string") throw new Error("缺少工具拒绝提示");
    expectChineseNaturalLanguage(rejectionMessage);
  });

  it("keeps ContentRef, continuation, and Memory failure guidance in Chinese", async () => {
    const messages: CanonicalMessage[] = [
      { id: "system", role: "system", content: [{ type: "text", text: "完成任务" }] },
      {
        id: "assistant", role: "assistant", completeness: "complete", stop: "tool_calls",
        provider: { provider: "fake", model: "fake" },
        content: [{ type: "tool_call", callId: "call", toolName: "read_chapter", rawInput: {}, parsedInput: {}, completeness: "complete" }]
      },
      {
        id: "tool", role: "tool", callId: "call", toolName: "read_chapter", status: "ok",
        content: [{ type: "json", value: { text: "湖".repeat(3_000), sourceVersions: [{ source: "document", id: "d", revision: 1 }] } }]
      }
    ];
    const request: CanonicalRequest = {
      invocationId: "invocation", requestId: "request", model: "fake", messages, tools: [],
      primaryTerminal: { name: "finish", description: "结束任务", inputSchema: { type: "object" } },
      toolChoice: "required", maxOutputTokens: 100
    };
    const recovery = new ContextRecovery({
      contentStore: {
        writeContent: async (invocationId, content, options = {}) => ({
          id: "ref", invocationId, mediaType: options.mediaType ?? "application/json",
          byteLength: Buffer.byteLength(content), sha256: "hash", storageClass: options.storageClass ?? "ephemeral"
        }),
        readContent: async () => null
      },
      countTokens: async (candidate) => ({
        inputTokens: candidate.messages.some((message) => message.role === "tool"
          && JSON.stringify(message).includes("contentRef")) ? 100 : 1_000
      }),
      nextId: () => "summary",
      contextWindow: 1_000,
      outputReserve: 100,
      externalizeAboveTokens: 100,
      compactContext: async () => ({ summary: "不应调用" })
    });
    const prepared = await recovery.prepare(request, true);
    const externalized = prepared.request.messages.find((message) => message.role === "tool");
    const externalizedBlock = externalized?.content.find((block) => block.type === "json");
    const retrievalInstruction = externalizedBlock?.type === "json"
      ? (externalizedBlock.value as { retrievalInstruction?: unknown }).retrievalInstruction
      : undefined;
    if (typeof retrievalInstruction !== "string") throw new Error("缺少 ContentRef 重读提示");
    expectChineseNaturalLanguage(retrievalInstruction);

    const candidate = buildContextCompactionCandidate({
      messages,
      primaryTerminal: "finish",
      includeNewestRound: true
    });
    if (!candidate) throw new Error("缺少压缩候选");
    const compacted = applySemanticCompaction(messages, candidate, "summary", "已保留关键语义。");
    const summary = compacted.find((message) => message.role === "context-summary");
    const summaryBlock = summary?.content[0];
    if (!summaryBlock || summaryBlock.type !== "text") throw new Error("缺少压缩摘要");
    const continuationRule = (JSON.parse(summaryBlock.text) as { continuationRule?: unknown }).continuationRule;
    if (typeof continuationRule !== "string") throw new Error("缺少摘要延续规则");
    expectChineseNaturalLanguage(continuationRule);

    const opened = new MemoryStore().openProject();
    const workspace = new MemoryWorkspace({ invocationId: "i", projectId: opened.project.id, mode: "interactive", base: opened.memory });
    expectChineseNaturalLanguage(workspace.rejectCommit({
      status: "conflict",
      generation: opened.memory.generation + 1,
      files: [{ path: "MEMORY.md", expectedRevision: 1, currentRevision: 2, reason: "content-changed" }]
    }, { ...opened.memory, generation: opened.memory.generation + 1 }).message);
    const failedWorkspace = new MemoryWorkspace({ invocationId: "failed", projectId: opened.project.id, mode: "interactive", base: opened.memory });
    expectChineseNaturalLanguage(failedWorkspace.failCommit().message);
  });

  it("keeps built-in Memory result guidance in Chinese", async () => {
    const store = new MemoryStore();
    const project = store.openProject();
    const memory = new MemoryService(store);
    memory.open({ invocationId: "invocation", projectId: project.project.id, mode: "interactive" });
    const tools = new Map(createMemoryTools(memory).map((tool) => [tool.name, tool]));
    const context: ToolContext = {
      invocationId: "invocation",
      requestId: "request",
      signal: new AbortController().signal,
      deadline: Date.now() + 1_000,
      project: {
        projectId: project.project.id,
        currentDocumentId: project.documents[0].id,
        currentDocumentRevision: project.documents[0].revision
      }
    };

    const listed = await tools.get("list_memory_files")!.run({}, context) as { message: string };
    const read = await tools.get("read_memory_file")!.run({ path: "MEMORY.md" }, context) as {
      message: string;
      content?: string;
    };
    expectChineseNaturalLanguage(listed.message);
    expectChineseNaturalLanguage(read.message);
    expect(read.content).toBe("# 项目 Memory\n");
  });
});
