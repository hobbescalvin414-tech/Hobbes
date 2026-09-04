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
    externalizeAboveTokens?: number;
    evidenceIds?: (message: CanonicalMessage) => readonly string[];
    shouldAbortCompactionFailure?: (cause: unknown) => boolean;
    writeContent?: ContentReferenceStore["writeContent"];
  } = {}
) {
  let next = 0;
  const writeContent = vi.fn<ContentReferenceStore["writeContent"]>(options.writeContent ?? (async (invocationId, content, options = {}) => ({
    id: `ref-${++next}`,
    invocationId,
    mediaType: options.mediaType ?? "application/octet-stream",
    byteLength: Buffer.byteLength(content),
    sha256: createHash("sha256").update(content).digest("hex"),
    storageClass: options.storageClass ?? "ephemeral"
  })));
  return {
    writeContent,
    recovery: new ContextRecovery({
      contentStore: { writeContent, readContent: async () => null }, countTokens, nextId: () => `summary-${++next}`,
      contextWindow: 1_600, outputReserve: 100, externalizeAboveTokens: options.externalizeAboveTokens ?? 100,
      previewCharacters: 20,
      compactContext: options.compactContext ?? (async () => ({ summary: "已压缩旧工具轮次，并保留继续任务所需的信息。" })),
      maxCompactionFailures: options.maxCompactionFailures, evidenceIds: options.evidenceIds,
      shouldAbortCompactionFailure: options.shouldAbortCompactionFailure
    })
  };
}

describe("ContextRecovery", () => {
  it("externalizes a large result while preserving its call pair, revision, hash, and preview", async () => {
    const { recovery, writeContent } = fixture();
    const result = await recovery.prepare(request([system, ...round("one", "湖".repeat(1_500))]), true);

    expect(writeContent).toHaveBeenCalledOnce();
    expect(result.request.messages.map((message) => message.role)).toEqual(["system", "assistant", "tool"]);
    const tool = result.request.messages[2];
    expect(tool).toMatchObject({ role: "tool", callId: "call-one" });
    expect(JSON.stringify(tool)).toContain('"source":"document"');
    expect(JSON.stringify(tool)).toContain('"contentRef"');
    expect(JSON.stringify(tool)).toContain("retrievalInstruction");
    expect(result.events.map((event) => event.type)).toEqual(["context/externalized", "context/reduced"]);
  });

  it("compacts only old complete rounds and keeps the newest round intact", async () => {
    const { recovery } = fixture(async (input) => ({
      inputTokens: input.messages.some((message) => message.role === "context-summary") ? 1_000 : 4_000
    }));
    const result = await recovery.prepare(request([system, ...round("old", "旧".repeat(1_000)), ...round("new", "新".repeat(1_000))]), true);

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

  it("compacts a single complete round when it is the only safe recovery boundary", async () => {
    const { recovery } = fixture(async (input) => ({
      inputTokens: input.messages.some((message) => message.role === "context-summary") ? 1_000 : 4_000
    }));
    const result = await recovery.prepare(request([system, ...round("only", "正文".repeat(1_000))]), true);

    expect(result.compacted).toBe(true);
    expect(result.request.messages.some((message) => message.id === "assistant-only")).toBe(false);
    expect(result.request.messages.some((message) => message.id === "tool-only")).toBe(false);
    expect(result.request.messages.filter((message) => message.role === "context-summary")).toHaveLength(1);
    expect(result.events.at(-1)).toMatchObject({
      type: "context/compacted",
      removedMessageIds: ["assistant-only", "tool-only"]
    });
  });

  it("preserves project-Memory authority through compaction", async () => {
    const { recovery } = fixture(async (input) => ({
      inputTokens: input.messages.some((message) => message.role === "context-summary") ? 1_000 : 4_000
    }));
    const result = await recovery.prepare(request([system, ...memoryRound()]), true);
    const summary = result.request.messages.find((message) => message.role === "context-summary");

    expect(summary?.content[0].text).toContain('"authority":"project-memory"');
    expect(summary?.content[0].text).toContain('"source":"project-memory-file"');
  });

  it("uses semantic compaction at ninety percent while retaining the newest complete round", async () => {
    const compactContext = vi.fn<SemanticCompactor>(async () => ({ summary: "旧轮次确认了第一章的叙述视角。" }));
    const { recovery } = fixture(async (input) => ({
      inputTokens: input.messages.some((message) => message.role === "context-summary") ? 1_000 : 1_350
    }), { compactContext, evidenceIds: (message) => [`evidence:${message.id}`] });
    const original = [system, ...round("old", "旧".repeat(1_000)), ...round("new", "新内容")];
    const result = await recovery.prepare(request(original), true);

    expect(result.compacted).toBe(true);
    expect(compactContext).toHaveBeenCalledOnce();
    const input = compactContext.mock.calls[0][0];
    expect(input.prompt).toBe(CONTEXT_COMPACTION_PROMPT);
    expect(input.messages.map((message) => message.id)).toEqual(["assistant-old", "tool-old"]);
    expect(input.manifest).toMatchObject({
      kind: "hobbes-context-compaction",
      primaryTerminal: "finish",
      removedMessageIds: ["assistant-old", "tool-old"],
      rounds: [{
        assistantMessageId: "assistant-old",
        toolResults: [{
          callId: "call-old", toolName: "read_chapter", status: "ok", authority: "manuscript",
          evidenceIds: ["evidence:tool-old"], contentRefs: [{ id: "ref-1" }]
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
    }), { compactContext, externalizeAboveTokens: 100_000 });

    await recovery.prepare(request([system, ...parallel]), true);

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
    }), { compactContext, externalizeAboveTokens: 100_000 });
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
      compactContext, maxCompactionFailures: 2, externalizeAboveTokens: 100_000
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
      externalizeAboveTokens: 100_000,
      shouldAbortCompactionFailure: (cause) => cause === cancelled
    });

    await expect(recovery.prepare(request([system, ...round("old", "旧"), ...round("new", "新")]), true))
      .rejects.toBe(cancelled);
  });

  it("continues with the original request when proactive ContentRef externalization fails", async () => {
    const compactContext = vi.fn<SemanticCompactor>(async () => ({ summary: "不应调用" }));
    const messages = [system, ...round("old", "旧".repeat(1_000)), ...round("new", "新")];
    const { recovery } = fixture(async () => ({ inputTokens: 1_400 }), {
      compactContext,
      writeContent: async () => { throw new Error("存储不可用"); }
    });

    const result = await recovery.prepare(request(messages), true);

    expect(result.compacted).toBe(false);
    expect(result.request.messages).toEqual(messages);
    expect(compactContext).not.toHaveBeenCalled();
  });

  it("fails safely without replacing canonical history when required compaction fails above capacity", async () => {
    const compactContext = vi.fn<SemanticCompactor>(async () => ({ summary: "" }));
    const messages = [system, ...round("only", "正文")];
    const original = structuredClone(messages);
    const { recovery } = fixture(async () => ({ inputTokens: 2_000 }), {
      compactContext, externalizeAboveTokens: 100_000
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
      compactContext, externalizeAboveTokens: 100_000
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

  it("integrates externalization, safe compaction, journaling, and continuation in AgentRuntime", async () => {
    const provider = new FakeProvider([
      toolCallEvents("read-one", "read_large", { key: "one" }),
      toolCallEvents("compact", "return_context_summary", { summary: "旧工具轮次已经读取并核验了正文来源。" }),
      toolCallEvents("finish", "finish_recovery", { answer: "done" })
    ]);
    provider.capabilities = () => ({ ...FakeProvider.prototype.capabilities(), contextWindow: 2_000, maxOutputTokens: 200 });
    provider.countTokens = async (input) => {
      const serialized = JSON.stringify(input.messages);
      if (serialized.includes('"role":"context-summary"')) return { inputTokens: 1_000 };
      const refs = input.messages.filter((message) => message.role === "tool" && JSON.stringify(message).includes("contentRef")).length;
      const raw = input.messages.some((message) => message.role === "tool" && !JSON.stringify(message).includes("contentRef"));
      if (raw || refs > 0) return { inputTokens: 5_000 };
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
      run: async ({ key }) => ({ text: key.repeat(3_000), sourceVersions: [{ source: "document", id: key, revision: 1 }] })
    };
    const journal = new MemoryExecutionJournal();
    const { writeContent } = fixture();
    const runtime = new AgentRuntime({
      provider, tools: [tool as ToolDefinition<unknown, unknown>], executionJournal: journal,
      contentReferenceStore: { writeContent, readContent: async () => null }
    });

    const outcome = await runtime.start(task, { topic: "lake" }, { projectId: "p", currentDocumentId: "d", currentDocumentRevision: 1 }).result;
    expect(outcome).toMatchObject({ value: { answer: "done" } });
    expect(provider.requests[1].primaryTerminal.name).toBe("return_context_summary");
    expect(provider.requests[1].tools).toEqual([]);
    expect(JSON.stringify(provider.requests[1].messages)).toContain("必须使用已授权的读取工具重新读取");
    const compactionBlock = provider.requests[1].messages[1].content[0];
    if (!compactionBlock || compactionBlock.type !== "text") throw new Error("test setup failed");
    const compactionPayload = JSON.parse(compactionBlock.text) as {
      manifest: { evidenceIds: string[] };
    };
    expect(compactionPayload.manifest.evidenceIds).toHaveLength(1);
    expect(provider.requests[2].messages.some((message) => message.role === "context-summary")).toBe(true);
    expect(outcome.diagnostics.usage.providerRequests).toBe(3);
    const events = await journal.read(provider.requests[0].invocationId);
    expect(events.some((event) => event.type === "context/externalized")).toBe(true);
    expect(events.some((event) => event.type === "context/compaction-requested")).toBe(true);
    expect(events.some((event) => event.type === "context/compaction-completed")).toBe(true);
    expect(events.some((event) => event.type === "context/compacted")).toBe(true);
    expect(events.some((event) => event.type === "invocation/completed" && (event.payload as { status?: string }).status === "succeeded")).toBe(true);
  });
});
