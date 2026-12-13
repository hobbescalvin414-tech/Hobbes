import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ContentReferenceStore } from "../src/runtime/persistence";
import { CONTEXT_COMPACTION_PROMPT, type SemanticCompactor } from "../src/runtime/contextCompaction";
import { ContextRecovery, type ContextRecoveryError } from "../src/runtime/recovery";
import { AgentRuntime } from "../src/runtime/runtime";
import { defineSchema } from "../src/runtime/schema";
import { FakeProvider, toolCallEvents } from "../src/runtime/fakeProvider";
import { MemoryExecutionJournal } from "../src/runtime/journal";
import type { CanonicalMessage, CanonicalRequest, TaskProfile, ToolDefinition } from "../src/runtime/types";

const system: CanonicalMessage = { id: "system", role: "system", content: [{ type: "text", text: "finish the task" }] };

function round(name: string, text: string): CanonicalMessage[] {
  return [
    {
      id: `assistant-${name}`,
      role: "assistant",
      completeness: "complete",
      stop: "tool_calls",
      provider: { provider: "fake", model: "fake" },
      content: [{ type: "tool_call", callId: `call-${name}`, toolName: "read_chapter", rawInput: {}, parsedInput: {}, completeness: "complete" }]
    },
    {
      id: `tool-${name}`,
      role: "tool",
      callId: `call-${name}`,
      toolName: "read_chapter",
      status: "ok",
      content: [{ type: "json", value: { text, sourceVersions: [{ source: "document", id: name, revision: 2 }] } }]
    }
  ];
}

function memoryRound(): CanonicalMessage[] {
  return [
    {
      id: "assistant-memory",
      role: "assistant",
      completeness: "complete",
      stop: "tool_calls",
      provider: { provider: "fake", model: "fake" },
      content: [{ type: "tool_call", callId: "call-memory", toolName: "read_memory_file", rawInput: {}, parsedInput: {}, completeness: "complete" }]
    },
    {
      id: "tool-memory",
      role: "tool",
      callId: "call-memory",
      toolName: "read_memory_file",
      status: "ok",
      content: [{ type: "json", value: {
        authority: "project-memory",
        content: "historical observation",
        sourceVersions: [{ source: "project-memory-file", id: "project:plot.md", revision: 3 }]
      } }]
    }
  ];
}

function request(messages: CanonicalMessage[]): CanonicalRequest {
  return {
    invocationId: "invocation-1",
    requestId: "request-1",
    model: "fake",
    messages,
    tools: [],
    primaryTerminal: { name: "finish", description: "finish", inputSchema: { type: "object" } },
    toolChoice: "required",
    maxOutputTokens: 100
  };
}

function fixture(
  countTokens = async (input: CanonicalRequest) => ({ inputTokens: JSON.stringify(input.messages).length }),
  options: {
    compactContext?: SemanticCompactor;
    maxCompactionFailures?: number;
    evidenceIds?: (message: CanonicalMessage) => readonly string[];
    shouldAbortCompactionFailure?: (cause: unknown) => boolean;
  } = {}
) {
  let next = 0;
  const writeContent = vi.fn<ContentReferenceStore["writeContent"]>(async (invocationId, content, options = {}) => ({
    id: `ref-${++next}`,
    invocationId,
    mediaType: options.mediaType ?? "application/octet-stream",
    byteLength: Buffer.byteLength(content),
    sha256: createHash("sha256").update(content).digest("hex"),
    storageClass: options.storageClass ?? "ephemeral"
  }));
  return {
    writeContent,
    recovery: new ContextRecovery({
      countTokens, nextId: () => `summary-${++next}`,
      contextWindow: 1_600, outputReserve: 100,
      compactContext: options.compactContext ?? (async () => ({ summary: "已压缩旧工具轮次，并保留继续任务所需的信息。" })),
      maxCompactionFailures: options.maxCompactionFailures, evidenceIds: options.evidenceIds,
      shouldAbortCompactionFailure: options.shouldAbortCompactionFailure
    })
  };
}

describe("ContextRecovery", () => {
  it("sends a large new result intact when it fits, without a per-result cap", async () => {
    const compactContext = vi.fn<SemanticCompactor>(async () => ({ summary: "不应调用" }));
    const { recovery } = fixture(async () => ({ inputTokens: 1_400 }), { compactContext });
    const messages = [system, ...round("one", "合成正文".repeat(50_000) + "最新末尾哨兵🪶𠮷")];
    const result = await recovery.prepare(request(messages), true);

    expect(result.request.messages).toEqual(messages);
    expect(JSON.stringify(result.request)).toContain("最新末尾哨兵🪶𠮷");
    expect(result.compacted).toBe(false);
    expect(result.events).toEqual([]);
    expect(compactContext).not.toHaveBeenCalled();
  });

  it("compacts only old complete rounds and keeps the newest round intact", async () => {
    const { recovery } = fixture(async (input) => ({
      inputTokens: input.messages.some((message) => message.role === "context-summary") ? 1_000 : 4_000
    }));
    const newest = round("new", "新".repeat(1_000) + "新末尾哨兵🪶𠮷");
    const result = await recovery.prepare(request([system, ...round("old", "旧".repeat(1_000)), ...newest]), true);

    expect(result.request.messages.filter((message) => message.id.endsWith("-new"))).toEqual(newest);

    expect(result.compacted).toBe(true);
    expect(result.request.messages.some((message) => message.id === "assistant-old")).toBe(false);
    expect(result.request.messages.some((message) => message.id === "tool-old")).toBe(false);
    expect(result.request.messages.some((message) => message.id === "assistant-new")).toBe(true);
    expect(result.request.messages.some((message) => message.id === "tool-new")).toBe(true);
    const summary = result.request.messages.find((message) => message.role === "context-summary");
    expect(summary?.content[0].text).toContain('"source":"document"');
    expect(summary?.content[0].text).toContain('"objective":"finish the task"');
    expect(summary?.content[0].text).toContain("continuationRule");
    expect(summary?.content[0].text).toContain('"toolName":"read_chapter"');
    expect(summary?.content[0].text).toContain('"inputPreview":"{}"');
    expect(summary?.content[0].text).toContain('"resultPreview"');
    expect(summary?.content[0].text).toContain('"authority":"manuscript"');
  });

  it("fails explicitly rather than replacing an oversized unread result with a preview or summary", async () => {
    const compactContext = vi.fn<SemanticCompactor>(async () => ({ summary: "不应调用" }));
    const { recovery } = fixture(async () => ({ inputTokens: 4_000 }), { compactContext });
    const messages = [system, ...round("only", "正文".repeat(1_000) + "未读末尾哨兵🪶𠮷")];
    const original = structuredClone(messages);

    await expect(recovery.prepare(request(messages), true)).rejects.toMatchObject({
      code: "context-exhausted",
      message: expect.stringContaining("未截断正文")
    });
    expect(messages).toEqual(original);
    expect(compactContext).not.toHaveBeenCalled();
  });

  it("preserves project-Memory authority through compaction", async () => {
    const { recovery } = fixture(async (input) => ({
      inputTokens: input.messages.some((message) => message.role === "context-summary") ? 1_000 : 4_000
    }));
    const result = await recovery.prepare(request([system, ...memoryRound(), ...round("new", "新正文")]), true);
    const summary = result.request.messages.find((message) => message.role === "context-summary");

    expect(summary?.content[0].text).toContain('"authority":"project-memory"');
    expect(summary?.content[0].text).toContain('"source":"project-memory-file"');
  });

  it("uses semantic compaction at ninety percent while retaining the newest complete round", async () => {
    const compactContext = vi.fn<SemanticCompactor>(async () => ({ summary: "旧轮次确认了第一章的叙述视角。" }));
    const { recovery } = fixture(async (input) => ({
      inputTokens: input.messages.some((message) => message.role === "context-summary") ? 1_000 : 1_350
    }), { compactContext, evidenceIds: (message) => [`evidence:${message.id}`] });
    const original = [system, ...round("old", "旧".repeat(10_000) + "旧末尾哨兵🪶𠮷"), ...round("new", "新".repeat(10_000) + "新末尾哨兵🪶𠮷")];
    const result = await recovery.prepare(request(original), true);

    expect(result.compacted).toBe(true);
    expect(compactContext).toHaveBeenCalledOnce();
    const input = compactContext.mock.calls[0][0];
    expect(input.prompt).toBe(CONTEXT_COMPACTION_PROMPT);
    expect(input.messages).toEqual(original.slice(1, 3));
    expect(result.request.messages.filter((message) => message.id.endsWith("-new"))).toEqual(original.slice(3));
    expect(input.manifest).toMatchObject({
      kind: "hobbes-context-compaction",
      primaryTerminal: "finish",
      removedMessageIds: ["assistant-old", "tool-old"],
      rounds: [{
        assistantMessageId: "assistant-old",
        toolResults: [{
          callId: "call-old", toolName: "read_chapter", status: "ok", authority: "manuscript",
          evidenceIds: ["evidence:tool-old"], contentRefs: []
        }]
      }]
    });
    expect(result.request.messages.some((message) => message.id === "assistant-new")).toBe(true);
    expect(result.request.messages.some((message) => message.id === "tool-new")).toBe(true);
    const summary = result.request.messages.find((message) => message.role === "context-summary");
    expect(summary?.content[0].text).toContain("旧轮次确认了第一章的叙述视角");
    expect(summary?.content[0].text).toContain("必须通过已授权工具重新读取");
  });

  it("preserves parallel tool calls and all matching results in one compaction unit", async () => {
    const parallel: CanonicalMessage[] = [
      {
        id: "assistant-parallel", role: "assistant", completeness: "complete", stop: "tool_calls",
        provider: { provider: "fake", model: "fake" },
        content: [
          { type: "tool_call", callId: "call-a", toolName: "read_chapter", rawInput: { id: "a" }, parsedInput: { id: "a" }, completeness: "complete" },
          { type: "tool_call", callId: "call-b", toolName: "read_chapter", rawInput: { id: "b" }, parsedInput: { id: "b" }, completeness: "complete" }
        ]
      },
      { id: "tool-a", role: "tool", callId: "call-a", toolName: "read_chapter", status: "ok", content: [{ type: "json", value: { sourceVersions: [{ source: "document", id: "a", revision: 1 }] } }] },
      { id: "tool-b", role: "tool", callId: "call-b", toolName: "read_chapter", status: "error", content: [{ type: "text", text: "读取失败" }] }
    ];
    const compactContext = vi.fn<SemanticCompactor>(async () => ({ summary: "并行读取已完成。" }));
    const { recovery } = fixture(async (input) => ({
      inputTokens: input.messages.some((message) => message.role === "context-summary") ? 1_000 : 2_000
    }), { compactContext });

    await recovery.prepare(request([system, ...parallel, ...round("new", "新正文")]), true);

    const manifest = compactContext.mock.calls[0][0].manifest;
    expect(manifest.rounds[0].toolResults.map((result) => [result.callId, result.status])).toEqual([
      ["call-a", "ok"], ["call-b", "error"]
    ]);
    expect(manifest.removedMessageIds).toEqual(["assistant-parallel", "tool-a", "tool-b"]);
  });

  it("coalesces an older context summary instead of accumulating summaries", async () => {
    const compactContext = vi.fn<SemanticCompactor>(async () => ({ summary: "合并后的连续性摘要。" }));
    const { recovery } = fixture(async (input) => ({
      inputTokens: input.messages.some((message) => message.id.startsWith("summary-")) ? 1_000 : 1_400
    }), { compactContext });
    const previous: CanonicalMessage = {
      id: "previous-summary", role: "context-summary", content: [{ type: "text", text: JSON.stringify({
        kind: "hobbes-context-compaction",
        sourceVersions: [{ source: "project-memory-file", id: "p:plot.md", revision: 4 }],
        contentRefs: [{ id: "old-ref", sha256: "abc", byteLength: 12, mediaType: "application/json" }],
        evidenceIds: ["old-evidence"],
        summary: "旧摘要"
      }) }]
    };

    const result = await recovery.prepare(request([system, previous, ...round("old", "旧"), ...round("new", "新")]), true);

    expect(compactContext.mock.calls[0][0].manifest.previousSummaryMessageIds).toEqual(["previous-summary"]);
    expect(compactContext.mock.calls[0][0].messages.map((message) => message.id)).toEqual([
      "previous-summary", "assistant-old", "tool-old"
    ]);
    expect(compactContext.mock.calls[0][0].manifest).toMatchObject({
      sourceVersions: expect.arrayContaining([{ source: "project-memory-file", id: "p:plot.md", revision: 4 }]),
      contentRefs: [{ id: "old-ref", sha256: "abc", byteLength: 12, mediaType: "application/json" }],
      evidenceIds: ["old-evidence"]
    });
    expect(result.request.messages.filter((message) => message.role === "context-summary")).toHaveLength(1);
  });

  it("keeps canonical history when proactive semantic compaction fails below physical capacity", async () => {
    const compactContext = vi.fn<SemanticCompactor>(async () => { throw new Error("压缩服务暂时不可用"); });
    const { recovery } = fixture(async () => ({ inputTokens: 1_400 }), {
      compactContext, maxCompactionFailures: 2
    });
    const messages = [system, ...round("old", "旧内容"), ...round("new", "新内容")];
    const original = structuredClone(messages);

    const first = await recovery.prepare(request(messages), true);
    const second = await recovery.prepare(request(messages), true);
    const afterCircuit = await recovery.prepare(request(messages), true);

    expect(first.compacted).toBe(false);
    expect(first.request.messages).toEqual(original);
    expect(second.request.messages).toEqual(original);
    expect(afterCircuit.request.messages).toEqual(original);
    expect(compactContext).toHaveBeenCalledTimes(2);
  });

  it("propagates compaction cancellation instead of continuing the invocation", async () => {
    const cancelled = new Error("cancelled");
    const compactContext = vi.fn<SemanticCompactor>(async () => { throw cancelled; });
    const { recovery } = fixture(async () => ({ inputTokens: 1_400 }), {
      compactContext,
      shouldAbortCompactionFailure: (cause) => cause === cancelled
    });

    await expect(recovery.prepare(request([system, ...round("old", "旧"), ...round("new", "新")]), true))
      .rejects.toBe(cancelled);
  });

  it("fails safely without replacing canonical history when required compaction fails above capacity", async () => {
    const compactContext = vi.fn<SemanticCompactor>(async () => ({ summary: "" }));
    const messages = [system, ...round("old", "旧正文"), ...round("new", "新正文")];
    const original = structuredClone(messages);
    const { recovery } = fixture(async () => ({ inputTokens: 2_000 }), {
      compactContext
    });

    await expect(recovery.prepare(request(messages), true)).rejects.toMatchObject({ code: "context-exhausted" });
    expect(messages).toEqual(original);
  });

  it("refuses compaction at an incomplete tool boundary", async () => {
    const { recovery } = fixture(async () => ({ inputTokens: 4_000 }));
    await expect(recovery.prepare(request([system, ...round("one", "x".repeat(1_000))]), false))
      .rejects.toEqual(expect.objectContaining<Partial<ContextRecoveryError>>({ code: "unsafe-compaction-boundary" }));
  });

  it("never treats an incomplete assistant tool envelope as a compactable round", async () => {
    const compactContext = vi.fn<SemanticCompactor>(async () => ({ summary: "不应调用" }));
    const incomplete = structuredClone(round("one", "正文"));
    const assistant = incomplete[0];
    if (assistant.role !== "assistant") throw new Error("test setup failed");
    assistant.completeness = "incomplete";
    const { recovery } = fixture(async () => ({ inputTokens: 2_000 }), {
      compactContext
    });

    await expect(recovery.prepare(request([system, ...incomplete]), true)).rejects.toMatchObject({ code: "context-exhausted" });
    expect(compactContext).not.toHaveBeenCalled();
  });

  it("opens the circuit after repeated compaction failures", async () => {
    const { recovery } = fixture(async () => ({ inputTokens: 4_000 }));
    const oversized = request([system, ...round("one", "x".repeat(1_000)), ...round("two", "y".repeat(1_000))]);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(recovery.prepare(oversized, true)).rejects.toMatchObject({ code: "context-exhausted" });
    }
    await expect(recovery.prepare(oversized, true)).rejects.toMatchObject({ code: "compaction-circuit-open" });
  });

  it("updates token accounting without treating the threshold as a task limit", async () => {
    const count = vi.fn(async () => ({ inputTokens: 900, source: "provider" as const }));
    const { recovery } = fixture(count);
    const result = await recovery.prepare(request([system]), true);

    expect(result.compacted).toBe(false);
    expect(recovery.ledger.context).toEqual({
      currentTokens: 900,
      peakTokens: 900,
      reducedTokens: 0,
      compactions: 0,
      measurementSource: "provider"
    });
  });

  it.each(["complete", "oversized", "cancelled"])("accounts for context compaction and preserves new results (%s)", async (scenario) => {
    const provider = new FakeProvider([
      toolCallEvents("read-one", "read_large", { key: "one" }),
      toolCallEvents("read-two", "read_large", { key: "two" }),
      scenario === "cancelled" ? [
        { type: "response-start" },
        { type: "usage", usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 } },
        { type: "transport-error", error: { code: "cancelled", message: "Cancelled", retryable: false } }
      ] : toolCallEvents("compact", "return_context_summary", { summary: "旧工具轮次已经读取并核验了正文来源。" }),
      toolCallEvents("finish", "finish_recovery", { answer: "done" })
    ]);
    provider.capabilities = () => ({ ...FakeProvider.prototype.capabilities(), contextWindow: 2_000, maxOutputTokens: 200 });
    provider.countTokens = async (input) => {
      if (scenario === "oversized" && input.primaryTerminal.name === "return_context_summary") return { inputTokens: 2_001 };
      const serialized = JSON.stringify(input.messages);
      if (serialized.includes('"role":"context-summary"')) return { inputTokens: 1_000 };
      const results = input.messages.filter((message) => message.role === "tool").length;
      if (results > 1) return { inputTokens: 5_000 };
      return { inputTokens: 1_000 };
    };
    const input = defineSchema("1", z.object({ topic: z.string() }).strict());
    const output = defineSchema("1", z.object({ answer: z.string() }).strict());
    const toolInput = defineSchema("1", z.object({ key: z.string() }).strict());
    const toolOutput = defineSchema("1", z.object({ text: z.string(), sourceVersions: z.array(z.object({ source: z.string(), id: z.string(), revision: z.number() })) }).strict());
    const task: TaskProfile<{ topic: string }, { answer: string }> = {
      id: "recovery", version: "1", input, objective: "Read and finish.", instructions: [],
      context: { contributors: [], availableSources: ["manuscript"] },
      tools: [{ toolName: "read_large", access: ["manuscript:read"], allowedEffects: ["none"] }],
      primaryTerminal: { name: "finish_recovery", description: "finish", input: output },
      providerRequirements: ["native-tools"], activityMappingKey: "recovery",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    };
    const tool: ToolDefinition<{ key: string }, { text: string; sourceVersions: { source: string; id: string; revision: number }[] }> = {
      name: "read_large", version: "1", description: "read", input: toolInput, output: toolOutput,
      access: ["manuscript:read"], effect: "none", authority: "observe", approval: "never",
      parallelSafety: "parallel-safe", idempotency: "idempotent", repeatability: "repeatable",
      run: async ({ key }) => ({ text: key.repeat(3_000) + `${key}-末尾哨兵🪶𠮷`, sourceVersions: [{ source: "document", id: key, revision: 1 }] })
    };
    const journal = new MemoryExecutionJournal();
    const { writeContent } = fixture();
    const runtime = new AgentRuntime({
      provider, tools: [tool as ToolDefinition<unknown, unknown>], executionJournal: journal,
      contentReferenceStore: { writeContent, readContent: async () => null }
    });

    const handle = runtime.start(task, { topic: "lake" }, { projectId: "p", currentDocumentId: "d", currentDocumentRevision: 1 });
    if (scenario === "cancelled") {
      await expect(handle.result).rejects.toMatchObject({
        code: "cancelled",
        providerUsage: { providerRequests: 3, inputTokens: 24, outputTokens: 11, totalTokens: 35 }
      });
      expect(provider.requests).toHaveLength(3);
      return;
    }
    if (scenario === "oversized") {
      await expect(handle.result).rejects.toMatchObject({ code: "context-exhausted" });
      expect(provider.requests).toHaveLength(2);
      const events = await journal.read(provider.requests[0].invocationId);
      expect(events.some((event) => event.type === "context/compaction-failed")).toBe(true);
      expect(events.some((event) => event.type === "context/compacted")).toBe(false);
      return;
    }
    const outcome = await handle.result;
    expect(outcome).toMatchObject({ value: { answer: "done" } });
    expect(JSON.stringify(provider.requests[1].messages)).toContain("one-末尾哨兵🪶𠮷");
    expect(provider.requests[2].primaryTerminal.name).toBe("return_context_summary");
    expect(provider.requests[2].tools).toEqual([]);
    expect(JSON.stringify(provider.requests[2].messages)).toContain("必须使用已授权的读取工具重新读取");
    const compactionBlock = provider.requests[2].messages[1].content[0];
    if (!compactionBlock || compactionBlock.type !== "text") throw new Error("test setup failed");
    const compactionPayload = JSON.parse(compactionBlock.text) as {
      manifest: { evidenceIds: string[] };
    };
    expect(compactionPayload.manifest.evidenceIds).toHaveLength(1);
    expect(compactionBlock.text).toContain("one-末尾哨兵🪶𠮷");
    expect(compactionBlock.text).not.toContain("two-末尾哨兵🪶𠮷");
    expect(JSON.stringify(provider.requests[3].messages)).toContain("two-末尾哨兵🪶𠮷");
    expect(provider.requests[3].messages.some((message) => message.role === "context-summary")).toBe(true);
    expect(outcome.diagnostics.usage.providerRequests).toBe(4);
    const events = await journal.read(provider.requests[0].invocationId);
    expect(events.some((event) => event.type === "context/externalized")).toBe(false);
    expect(events.some((event) => event.type === "context/compaction-requested")).toBe(true);
    expect(events.some((event) => event.type === "context/compaction-completed")).toBe(true);
    expect(events.some((event) => event.type === "context/compacted")).toBe(true);
    expect(events.some((event) => event.type === "invocation/completed" && (event.payload as { status?: string }).status === "succeeded")).toBe(true);
  });
});
