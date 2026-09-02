import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ContentReferenceStore } from "../src/runtime/persistence";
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

function fixture(countTokens = async (input: CanonicalRequest) => ({ inputTokens: JSON.stringify(input.messages).length })) {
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
      contentStore: { writeContent, readContent: async () => null }, countTokens, nextId: () => `summary-${++next}`,
      contextWindow: 1_600, outputReserve: 100, externalizeAboveTokens: 100, previewCharacters: 20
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
    expect(summary?.content[0].text).toContain("remainingWork");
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

  it("refuses compaction at an incomplete tool boundary", async () => {
    const { recovery } = fixture(async () => ({ inputTokens: 4_000 }));
    await expect(recovery.prepare(request([system, ...round("one", "x".repeat(1_000))]), false))
      .rejects.toEqual(expect.objectContaining<Partial<ContextRecoveryError>>({ code: "unsafe-compaction-boundary" }));
  });

  it("opens the circuit after repeated compaction failures", async () => {
    const { recovery } = fixture(async () => ({ inputTokens: 4_000 }));
    const oversized = request([system, ...round("one", "x".repeat(1_000)), ...round("two", "y".repeat(1_000))]);

    await expect(recovery.prepare(oversized, true)).rejects.toMatchObject({ code: "context-exhausted" });
    await expect(recovery.prepare(oversized, true)).rejects.toMatchObject({ code: "context-exhausted" });
    await expect(recovery.prepare(oversized, true)).rejects.toMatchObject({ code: "compaction-circuit-open" });
  });

  it("updates token accounting without treating the threshold as a task limit", async () => {
    const count = vi.fn(async () => ({ inputTokens: 900 }));
    const { recovery } = fixture(count);
    const result = await recovery.prepare(request([system]), true);

    expect(result.compacted).toBe(false);
    expect(recovery.ledger.context).toEqual({ currentTokens: 900, peakTokens: 900, reducedTokens: 0, compactions: 0 });
  });

  it("integrates externalization, safe compaction, journaling, and continuation in AgentRuntime", async () => {
    const provider = new FakeProvider([
      toolCallEvents("read-one", "read_large", { key: "one" }),
      toolCallEvents("read-two", "read_large", { key: "two" }),
      toolCallEvents("finish", "finish_recovery", { answer: "done" })
    ]);
    provider.capabilities = () => ({ ...FakeProvider.prototype.capabilities(), contextWindow: 2_000, maxOutputTokens: 200 });
    provider.countTokens = async (input) => {
      const serialized = JSON.stringify(input.messages);
      if (serialized.includes('"role":"context-summary"')) return { inputTokens: 1_000 };
      const refs = input.messages.filter((message) => message.role === "tool" && JSON.stringify(message).includes("contentRef")).length;
      const raw = input.messages.some((message) => message.role === "tool" && !JSON.stringify(message).includes("contentRef"));
      if (raw || refs > 1) return { inputTokens: 5_000 };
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

    await expect(runtime.start(task, { topic: "lake" }, { projectId: "p", currentDocumentId: "d", currentDocumentRevision: 1 }).result)
      .resolves.toMatchObject({ value: { answer: "done" } });
    expect(provider.requests[1].messages.some((message) => message.role === "tool" && JSON.stringify(message).includes("contentRef"))).toBe(true);
    expect(provider.requests[2].messages.some((message) => message.role === "context-summary")).toBe(true);
    const events = await journal.read(provider.requests[0].invocationId);
    expect(events.some((event) => event.type === "context/externalized")).toBe(true);
    expect(events.some((event) => event.type === "context/compacted")).toBe(true);
    expect(events.some((event) => event.type === "invocation/completed" && (event.payload as { status?: string }).status === "succeeded")).toBe(true);
  });
});
