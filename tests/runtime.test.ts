import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DomainError } from "../src/shared/domainError";
import {
  AgentRuntime,
  FakeProvider,
  MemoryExecutionJournal,
  defineSchema,
  toolCallEvents,
  type ProviderEvent,
  type ExecutionJournal,
  type RuntimeError,
  type TaskProfile,
  type ToolDefinition
} from "../src/runtime";

const inputSchema = defineSchema("1", z.object({ topic: z.string() }).strict());
const terminalSchema = defineSchema("1", z.object({ answer: z.string().min(1) }).strict());
const readInput = defineSchema("1", z.object({ query: z.string() }).strict());
const readOutput = defineSchema("1", z.object({ excerpt: z.string() }).strict());

function task(): TaskProfile<{ topic: string }, { answer: string }> {
  return {
    id: "test-task",
    version: "1",
    input: inputSchema,
    objective: "Inspect context and answer.",
    instructions: [{ id: "rules", text: "Use the read tool when useful." }],
    context: { contributors: [], availableSources: [] },
    tools: [{ toolName: "read_context", access: ["manuscript:read"], allowedEffects: ["none"] }],
    primaryTerminal: { name: "finish_test", description: "Finish the test", input: terminalSchema },
    providerRequirements: ["native-tools"],
    activityMappingKey: "test",
    turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
  };
}

function readTool(run = vi.fn(async ({ query }: { query: string }) => ({ excerpt: `found:${query}` }))): ToolDefinition<{ query: string }, { excerpt: string }> {
  return {
    name: "read_context",
    version: "1",
    description: "Read context",
    input: readInput,
    output: readOutput,
    access: ["manuscript:read"],
    effect: "none",
    authority: "observe",
    approval: "never",
    parallelSafety: "parallel-safe",
    idempotency: "idempotent",
    repeatability: "repeatable",
    run
  };
}

function runtime(provider: FakeProvider, journal: ExecutionJournal = new MemoryExecutionJournal(), tool = readTool()) {
  let id = 0;
  return {
    journal,
    runtime: new AgentRuntime({ provider, tools: [tool as ToolDefinition<unknown, unknown>], executionJournal: journal, ids: { next: () => `id-${++id}` }, clock: { now: () => 1_700_000_000_000 } })
  };
}

const project = { projectId: "project", currentDocumentId: "chapter", currentDocumentRevision: 3 };

describe("AgentRuntime", () => {
  it.each(["success", "domain-rejection"] as const)("stops on Journal failure after a %s result without settling the call twice", async (outcome) => {
    const provider = new FakeProvider([
      toolCallEvents("read", "read_context", { query: "lake" }),
      toolCallEvents("finish", "finish_test", { answer: "must not continue" })
    ]);
    const events: Parameters<ExecutionJournal["append"]>[0][] = [];
    let failed = false;
    const journal: ExecutionJournal = {
      async append(event) {
        events.push(structuredClone(event));
        if (!failed && (event.type === "tool/completed" || event.type === "tool/rejected")) {
          failed = true;
          throw new Error("Journal persistence failed");
        }
      },
      async read() { return events; }
    };
    const tool = readTool();
    if (outcome === "domain-rejection") tool.validate = async () => ({ ok: false, code: "scope", message: "Rejected", retryableByModel: false });
    const { runtime: agent } = runtime(provider, journal, tool);
    await expect(agent.start(task(), { topic: "journal failure" }, project).result).rejects.toThrow("Journal persistence failed");
    expect(provider.requests).toHaveLength(1);
    expect(tool.run).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
    const results = events.filter((event) => event.type === "tool/completed" || event.type === "tool/rejected");
    expect(results).toHaveLength(1);
    expect(results[0].payload).toMatchObject({ callId: "read", status: outcome === "success" ? "ok" : "rejected" });
  });

  it.each([
    { cause: new DomainError("memory-read-required", "请先读取 MEMORY.md。"), expected: { code: "memory-read-required", message: "请先读取 MEMORY.md。", retryableByModel: true } },
    { cause: new DomainError("memory-workspace-unavailable", "请停止 Memory 工作。", false), expected: { code: "memory-workspace-unavailable", message: "请停止 Memory 工作。", retryableByModel: false } },
    { cause: new Error("private-database-path-and-secret"), expected: { code: "tool-error", message: "工具执行失败；本次调用没有产生可用结果。" } },
    { cause: { code: "fake-domain-error", message: "private-database-path-and-secret", retryableByModel: true }, expected: { code: "tool-error", message: "工具执行失败；本次调用没有产生可用结果。" } }
  ])("returns only explicitly safe domain failures to the model: $expected.code", async ({ cause, expected }) => {
    const provider = new FakeProvider([
      toolCallEvents("failed-read", "read_context", { query: "lake" }),
      toolCallEvents("finish", "finish_test", { answer: "continued" })
    ]);
    const run = vi.fn(async () => { throw cause; });
    const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), readTool(run));
    await expect(agent.start(task(), { topic: "failure" }, project).result).resolves.toMatchObject({ value: { answer: "continued" } });
    const message = provider.requests[1].messages.find((item) => item.role === "tool" && item.callId === "failed-read");
    expect(message).toMatchObject({ status: "error", content: [{ type: "json", value: { error: expected } }] });
    expect(JSON.stringify(provider.requests)).not.toContain("private-database-path-and-secret");
  });

  it("derives the Provider declaration and local validation from the same schema", async () => {
    const provider = new FakeProvider([
      toolCallEvents("bad", "read_context", { query: "lake", extra: "not allowed" }),
      toolCallEvents("finish", "finish_test", { answer: "repaired" })
    ]);
    const run = vi.fn(async ({ query }: { query: string }) => ({ excerpt: query }));
    const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), readTool(run));

    await expect(agent.start(task(), { topic: "schema" }, project).result).resolves.toMatchObject({ value: { answer: "repaired" } });

    expect(provider.requests[0].tools).toEqual([
      expect.objectContaining({
        name: "read_context",
        inputSchema: readInput.jsonSchema()
      })
    ]);
    expect(run).not.toHaveBeenCalled();
    expect(provider.requests[1].messages).toContainEqual(
      expect.objectContaining({ role: "tool", callId: "bad", status: "rejected" })
    );
  });

  it("executes a repeatable read tool and completes only through the declared terminal", async () => {
    const provider = new FakeProvider([
      toolCallEvents("call-read-1", "read_context", { query: "lake" }),
      toolCallEvents("call-read-2", "read_context", { query: "bell" }),
      toolCallEvents("call-terminal", "finish_test", { answer: "done" })
    ]);
    const run = vi.fn(async ({ query }: { query: string }) => ({ excerpt: `found:${query}` }));
    const { runtime: agent, journal } = runtime(provider, new MemoryExecutionJournal(), readTool(run));

    const outcome = await agent.start(task(), { topic: "motifs" }, project).result;

    expect(outcome.value).toEqual({ answer: "done" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(provider.requests[1].messages).toContainEqual(expect.objectContaining({ role: "tool", callId: "call-read-1", status: "ok" }));
    expect(outcome.diagnostics.toolTrace).toEqual([
      { callId: "call-read-1", toolName: "read_context", outcome: "ok" },
      { callId: "call-read-2", toolName: "read_context", outcome: "ok" },
      { callId: "call-terminal", toolName: "finish_test", outcome: "ok" }
    ]);
    expect(await journal.read(outcome.diagnostics.invocationId)).toEqual(expect.arrayContaining([expect.objectContaining({ type: "terminal/proposed" })]));
    expect((await journal.read(outcome.diagnostics.invocationId)).at(-1)).toMatchObject({ type: "invocation/completed", payload: { status: "succeeded" } });
  });

  it("records a matching successful result before accepting the primary terminal", async () => {
    const provider = new FakeProvider([toolCallEvents("terminal-call", "finish_test", { answer: "done" })]);
    const { runtime: agent, journal } = runtime(provider);

    const outcome = await agent.start(task(), { topic: "x" }, project).result;
    const events = await journal.read(outcome.diagnostics.invocationId);
    const resultIndex = events.findIndex((event) => event.type === "tool/completed");
    const terminalIndex = events.findIndex((event) => event.type === "terminal/proposed");

    expect(events[resultIndex].payload).toMatchObject({ callId: "terminal-call", status: "ok" });
    expect(resultIndex).toBeGreaterThan(-1);
    expect(terminalIndex).toBeGreaterThan(resultIndex);
    expect(outcome.diagnostics.toolTrace).toContainEqual({ callId: "terminal-call", toolName: "finish_test", outcome: "ok" });
  });

  it("returns a same-call-ID error for invalid complete arguments without executing", async () => {
    const provider = new FakeProvider([
      toolCallEvents("bad-call", "read_context", { wrong: true }),
      toolCallEvents("finish", "finish_test", { answer: "recovered" })
    ]);
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), readTool(run));

    const outcome = await agent.start(task(), { topic: "x" }, project).result;

    expect(run).not.toHaveBeenCalled();
    expect(provider.requests[1].messages).toContainEqual(expect.objectContaining({ role: "tool", callId: "bad-call", status: "rejected" }));
    expect(outcome.value.answer).toBe("recovered");
  });

  it("returns a same-call-ID rejection for an unknown tool", async () => {
    const provider = new FakeProvider([
      toolCallEvents("unknown-call", "read_secret", { path: "/" }),
      toolCallEvents("finish", "finish_test", { answer: "safe" })
    ]);
    const { runtime: agent } = runtime(provider);

    const outcome = await agent.start(task(), { topic: "x" }, project).result;

    expect(outcome.value).toEqual({ answer: "safe" });
    expect(provider.requests[1].messages).toContainEqual(
      expect.objectContaining({ role: "tool", callId: "unknown-call", toolName: "read_secret", status: "rejected" })
    );
  });

  it("runs domain validation before tool execution", async () => {
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const tool = readTool(run);
    tool.validate = vi.fn(async () => ({ ok: false, code: "stale-cursor", message: "Cursor is stale", retryableByModel: true }));
    const provider = new FakeProvider([
      toolCallEvents("stale", "read_context", { query: "old cursor" }),
      toolCallEvents("finish", "finish_test", { answer: "recovered" })
    ]);
    const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), tool);

    await expect(agent.start(task(), { topic: "x" }, project).result).resolves.toMatchObject({ value: { answer: "recovered" } });
    expect(tool.validate).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(provider.requests[1].messages).toContainEqual(expect.objectContaining({
      role: "tool",
      callId: "stale",
      status: "rejected",
      content: [{ type: "json", value: { error: { code: "stale-cursor", message: "Cursor is stale", retryableByModel: true } } }]
    }));
  });

  it("rejects a tool when its effect exceeds the task grant", async () => {
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const tool = { ...readTool(run), effect: "local-durable" as const };
    const provider = new FakeProvider([
      toolCallEvents("write-shaped", "read_context", { query: "x" }),
      toolCallEvents("finish", "finish_test", { answer: "safe" })
    ]);
    const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), tool);

    await expect(agent.start(task(), { topic: "x" }, project).result).resolves.toMatchObject({ value: { answer: "safe" } });
    expect(run).not.toHaveBeenCalled();
    expect(provider.requests[1].messages).toContainEqual(expect.objectContaining({
      role: "tool",
      callId: "write-shaped",
      status: "rejected",
      content: [{ type: "json", value: { error: expect.objectContaining({ retryableByModel: false }) } }]
    }));
  });

  it("enforces tool approval without allowing an explicit-author-confirmation downgrade", async () => {
    for (const approval of ["per-call", "explicit-author-confirmation"] as const) {
      const run = vi.fn(async () => ({ excerpt: "never" }));
      const tool = { ...readTool(run), approval };
      const configuredTask = task();
      configuredTask.tools = [{
        ...configuredTask.tools[0],
        approvalOverride: approval === "explicit-author-confirmation" ? "never" : undefined
      }];
      const provider = new FakeProvider([
        toolCallEvents(`approval-${approval}`, "read_context", { query: "x" }),
        toolCallEvents(`finish-${approval}`, "finish_test", { answer: "safe" })
      ]);
      const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), tool);

      await expect(agent.start(configuredTask, { topic: "x" }, project).result).resolves.toMatchObject({ value: { answer: "safe" } });
      expect(run).not.toHaveBeenCalled();
      expect(provider.requests[0].tools.map(tool => tool.name)).not.toContain("read_context");
      expect(provider.requests[1].messages).toContainEqual(expect.objectContaining({
        role: "tool",
        callId: `approval-${approval}`,
        status: "rejected",
        content: [{ type: "json", value: { error: expect.objectContaining({ retryableByModel: false }) } }]
      }));
    }
  });

  it("allows never and task-grant approval policies", async () => {
    for (const approval of ["never", "task-grant"] as const) {
      const run = vi.fn(async () => ({ excerpt: "ok" }));
      const provider = new FakeProvider([
        toolCallEvents(`approved-${approval}`, "read_context", { query: "x" }),
        toolCallEvents(`finish-${approval}`, "finish_test", { answer: "done" })
      ]);
      const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), { ...readTool(run), approval });

      await agent.start(task(), { topic: "x" }, project).result;
      expect(run).toHaveBeenCalledOnce();
    }
  });

  it("returns one matching error result when a tool execution fails", async () => {
    const run = vi.fn(async () => {
      throw new Error("reader unavailable");
    });
    const provider = new FakeProvider([
      toolCallEvents("failed-read", "read_context", { query: "x" }),
      toolCallEvents("finish", "finish_test", { answer: "continued" })
    ]);
    const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), readTool(run));

    const outcome = await agent.start(task(), { topic: "x" }, project).result;
    const results = provider.requests[1].messages.filter(
      (message) => message.role === "tool" && message.callId === "failed-read"
    );

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ status: "error", callId: "failed-read", toolName: "read_context" });
    expect(outcome.diagnostics.errors).toContainEqual({ code: "tool", message: "reader unavailable" });
  });

  it("rejects mixed terminal and ordinary calls with one result for every call ID", async () => {
    const mixed: ProviderEvent[] = [
      { type: "response-start" },
      { type: "block-start", index: 0, block: "tool-call" },
      { type: "tool-call-start", index: 0, callId: "read", toolName: "read_context" },
      { type: "tool-arguments-delta", index: 0, raw: '{"query":"x"}' },
      { type: "block-end", index: 0 },
      { type: "block-start", index: 1, block: "tool-call" },
      { type: "tool-call-start", index: 1, callId: "terminal", toolName: "finish_test" },
      { type: "tool-arguments-delta", index: 1, raw: '{"answer":"bad mix"}' },
      { type: "block-end", index: 1 },
      { type: "response-end", finishReason: "tool_calls" }
    ];
    const provider = new FakeProvider([mixed, toolCallEvents("finish-2", "finish_test", { answer: "ok" })]);
    const { runtime: agent } = runtime(provider);

    await expect(agent.start(task(), { topic: "x" }, project).result).resolves.toMatchObject({ value: { answer: "ok" } });
    const results = provider.requests[1].messages.filter((message) => message.role === "tool");
    expect(results.map((message) => message.callId)).toEqual(["read", "terminal"]);
  });

  it("preserves mixed text, reasoning, and tool block order", async () => {
    const mixed: ProviderEvent[] = [
      { type: "response-start", providerResponseId: "mixed" },
      { type: "block-start", index: 0, block: "text" },
      { type: "text-delta", index: 0, text: "Checking context." },
      { type: "block-end", index: 0 },
      { type: "block-start", index: 1, block: "reasoning" },
      { type: "reasoning-delta", index: 1, value: "private-token" },
      { type: "block-end", index: 1 },
      { type: "block-start", index: 2, block: "tool-call" },
      { type: "tool-call-start", index: 2, callId: "read", toolName: "read_context" },
      { type: "tool-arguments-delta", index: 2, raw: '{"query":"lake"}' },
      { type: "block-end", index: 2 },
      { type: "response-end", finishReason: "tool_calls" }
    ];
    const provider = new FakeProvider([mixed, toolCallEvents("finish", "finish_test", { answer: "done" })]);
    const { runtime: agent } = runtime(provider);

    await agent.start(task(), { topic: "x" }, project).result;

    const assistant = provider.requests[1].messages.find((message) => message.role === "assistant");
    expect(assistant?.content.map((block) => block.type)).toEqual(["text", "reasoning", "tool_call"]);
  });

  it("pairs every call in an ordinary multi-tool response exactly once and in Provider order", async () => {
    const calls: ProviderEvent[] = [
      { type: "response-start" },
      ...["first", "second", "third"].flatMap((callId, index): ProviderEvent[] => [
        { type: "block-start", index, block: "tool-call" },
        { type: "tool-call-start", index, callId, toolName: "read_context" },
        { type: "tool-arguments-delta", index, raw: JSON.stringify({ query: callId }) },
        { type: "block-end", index }
      ]),
      { type: "response-end", finishReason: "tool_calls" }
    ];
    const provider = new FakeProvider([calls, toolCallEvents("finish", "finish_test", { answer: "done" })]);
    const { runtime: agent } = runtime(provider);

    await agent.start(task(), { topic: "x" }, project).result;

    const results = provider.requests[1].messages.filter((message) => message.role === "tool");
    expect(results.map((message) => message.callId)).toEqual(["first", "second", "third"]);
    expect(new Set(results.map((message) => message.callId)).size).toBe(3);
  });

  it("property: preserves one ordered result per call across generated mixed-success batch shapes", async () => {
    for (let sample = 1; sample <= 24; sample += 1) {
      const count = (sample % 7) + 1;
      const callIds = Array.from({ length: count }, (_, index) => `sample-${sample}-call-${index}`);
      const expectedStatuses = callIds.map((_, index) => index % 3 === 0 ? "ok" : "rejected");
      const calls: ProviderEvent[] = [
        { type: "response-start" },
        ...callIds.flatMap((callId, index): ProviderEvent[] => [
          { type: "block-start", index, block: "tool-call" },
          { type: "tool-call-start", index, callId, toolName: index % 3 === 2 ? "unknown_tool" : "read_context" },
          { type: "tool-arguments-delta", index, raw: '{"query":"' },
          { type: "tool-arguments-delta", index, raw: `${sample}:${index}` },
          { type: "tool-arguments-delta", index, raw: index % 3 === 1 ? '","extra":true}' : '"}' },
          { type: "block-end", index }
        ]),
        { type: "response-end", finishReason: "tool_calls" }
      ];
      const provider = new FakeProvider([calls, toolCallEvents(`finish-${sample}`, "finish_test", { answer: "done" })]);
      const { runtime: agent } = runtime(provider);

      await agent.start(task(), { topic: `sample-${sample}` }, project).result;

      const results = provider.requests[1].messages.filter((message) => message.role === "tool");
      expect(results.map((message) => message.callId)).toEqual(callIds);
      expect(results.map((message) => message.status)).toEqual(expectedStatuses);
    }
  });

  it("does not journal or execute an incomplete provider envelope", async () => {
    const provider = new FakeProvider([[
      { type: "response-start" },
      { type: "block-start", index: 0, block: "tool-call" },
      { type: "tool-call-start", index: 0, callId: "partial", toolName: "read_context" },
      { type: "tool-arguments-delta", index: 0, raw: '{"query":' }
    ]]);
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const { runtime: agent, journal } = runtime(provider, new MemoryExecutionJournal(), readTool(run));
    const handle = agent.start(task(), { topic: "x" }, project);

    await expect(handle.result).rejects.toMatchObject({ code: "provider-contract" });
    expect(run).not.toHaveBeenCalled();
    const events = await journal.read("id-1");
    expect(events.some((event) => event.type === "assistant/completed")).toBe(false);
  });

  it("property: never executes any generated early-terminated tool envelope", async () => {
    const complete = toolCallEvents("partial", "read_context", { query: "lake" });
    for (let prefixLength = 1; prefixLength < complete.length; prefixLength += 1) {
      const run = vi.fn(async () => ({ excerpt: "never" }));
      const { runtime: agent, journal } = runtime(
        new FakeProvider([complete.slice(0, prefixLength)]),
        new MemoryExecutionJournal(),
        readTool(run)
      );

      await expect(agent.start(task(), { topic: `prefix-${prefixLength}` }, project).result).rejects.toMatchObject({ code: "provider-contract" });
      expect(run).not.toHaveBeenCalled();
      expect((await journal.read("id-1")).some((event) => event.type === "assistant/completed")).toBe(false);
    }
  });

  it("does not journal or execute a response truncated by the Provider output limit", async () => {
    const truncated = toolCallEvents("truncated", "read_context", { query: "lake" }).map((event) =>
      event.type === "response-end" ? { ...event, finishReason: "length" as const } : event
    );
    const provider = new FakeProvider([truncated]);
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const { runtime: agent, journal } = runtime(provider, new MemoryExecutionJournal(), readTool(run));

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({ code: "provider-contract" });
    expect(run).not.toHaveBeenCalled();
    const events = await journal.read("id-1");
    expect(events.some((event) => event.type === "assistant/completed")).toBe(false);
  });

  it("returns a same-call-ID error for malformed JSON in a complete Provider envelope", async () => {
    const malformed: ProviderEvent[] = [
      { type: "response-start" },
      { type: "block-start", index: 0, block: "tool-call" },
      { type: "tool-call-start", index: 0, callId: "malformed", toolName: "read_context" },
      { type: "tool-arguments-delta", index: 0, raw: '{"query":' },
      { type: "block-end", index: 0 },
      { type: "response-end", finishReason: "tool_calls" }
    ];
    const provider = new FakeProvider([malformed, toolCallEvents("finish", "finish_test", { answer: "repaired" })]);
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), readTool(run));

    await expect(agent.start(task(), { topic: "x" }, project).result).resolves.toMatchObject({ value: { answer: "repaired" } });
    expect(run).not.toHaveBeenCalled();
    expect(provider.requests[1].messages).toContainEqual(expect.objectContaining({
      role: "tool",
      callId: "malformed",
      status: "rejected",
      content: [{ type: "json", value: { error: { code: "invalid-tool-call", message: "工具参数不是有效的 JSON", retryableByModel: true } } }]
    }));
  });

  it("rejects argument deltas emitted after a tool block ends", async () => {
    const lateDelta: ProviderEvent[] = [
      { type: "response-start" },
      { type: "block-start", index: 0, block: "tool-call" },
      { type: "tool-call-start", index: 0, callId: "late", toolName: "read_context" },
      { type: "tool-arguments-delta", index: 0, raw: '{"query":"safe"}' },
      { type: "block-end", index: 0 },
      { type: "tool-arguments-delta", index: 0, raw: ',"injected":true' },
      { type: "response-end", finishReason: "tool_calls" }
    ];
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const { runtime: agent, journal } = runtime(new FakeProvider([lateDelta]), new MemoryExecutionJournal(), readTool(run));

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({ code: "provider-contract" });
    expect(run).not.toHaveBeenCalled();
    expect((await journal.read("id-1")).some((event) => event.type === "assistant/completed")).toBe(false);
  });

  it("rejects argument deltas emitted before tool-call-start", async () => {
    const earlyDelta: ProviderEvent[] = [
      { type: "response-start" },
      { type: "block-start", index: 0, block: "tool-call" },
      { type: "tool-arguments-delta", index: 0, raw: '{"query":"unsafe"}' },
      { type: "tool-call-start", index: 0, callId: "early", toolName: "read_context" },
      { type: "block-end", index: 0 },
      { type: "response-end", finishReason: "tool_calls" }
    ];
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const { runtime: agent } = runtime(new FakeProvider([earlyDelta]), new MemoryExecutionJournal(), readTool(run));

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({ code: "provider-contract" });
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects every event emitted after response-end", async () => {
    const afterEnd: ProviderEvent[] = [
      ...toolCallEvents("late", "read_context", { query: "safe" }),
      { type: "tool-arguments-delta", index: 0, raw: " " }
    ];
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const { runtime: agent } = runtime(new FakeProvider([afterEnd]), new MemoryExecutionJournal(), readTool(run));

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({ code: "provider-contract" });
    expect(run).not.toHaveBeenCalled();
  });

  it("does not execute a response with an unknown finish reason", async () => {
    const unknown = toolCallEvents("unknown-finish", "read_context", { query: "lake" }).map((event) =>
      event.type === "response-end" ? { ...event, finishReason: "unknown" as const } : event
    );
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const provider = new FakeProvider([unknown]);
    const { runtime: agent, journal } = runtime(provider, new MemoryExecutionJournal(), readTool(run));

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({ code: "provider-contract" });
    expect(run).not.toHaveBeenCalled();
    expect((await journal.read("id-1")).some((event) => event.type === "assistant/completed")).toBe(false);
  });

  it("rejects duplicate call IDs before executing an ambiguous tool round", async () => {
    const duplicateIds: ProviderEvent[] = [
      { type: "response-start" },
      ...["first", "second"].flatMap((query, index): ProviderEvent[] => [
        { type: "block-start", index, block: "tool-call" },
        { type: "tool-call-start", index, callId: "duplicate", toolName: "read_context" },
        { type: "tool-arguments-delta", index, raw: JSON.stringify({ query }) },
        { type: "block-end", index }
      ]),
      { type: "response-end", finishReason: "tool_calls" }
    ];
    const provider = new FakeProvider([duplicateIds]);
    const run = vi.fn(async ({ query }: { query: string }) => ({ excerpt: query }));
    const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), readTool(run));

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({ code: "provider-contract" });
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects a call ID reused by a later Provider response", async () => {
    const provider = new FakeProvider([
      toolCallEvents("reused", "read_context", { query: "first" }),
      toolCallEvents("reused", "read_context", { query: "second" })
    ]);
    const run = vi.fn(async ({ query }: { query: string }) => ({ excerpt: query }));
    const { runtime: agent, journal } = runtime(provider, new MemoryExecutionJournal(), readTool(run));

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({ code: "provider-contract" });
    expect(run).toHaveBeenCalledTimes(1);
    const events = await journal.read("id-1");
    expect(events.filter((event) => event.type === "assistant/completed")).toHaveLength(1);
    expect(events.filter((event) => event.type === "tool/completed")).toHaveLength(1);
  });

  it("requires call IDs and never fabricates tool results", async () => {
    const events = toolCallEvents("placeholder", "read_context", { query: "x" }).map((event) =>
      event.type === "tool-call-start" ? { ...event, callId: undefined } : event
    );
    const provider = new FakeProvider([events]);
    const { runtime: agent } = runtime(provider);

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toEqual(expect.objectContaining<Partial<RuntimeError>>({ code: "provider-contract" }));
  });

  it("continues after intermediate text rather than treating text as completion", async () => {
    const textOnly: ProviderEvent[] = [
      { type: "response-start" },
      { type: "block-start", index: 0, block: "text" },
      { type: "text-delta", index: 0, text: "I am still thinking." },
      { type: "block-end", index: 0 },
      { type: "response-end", finishReason: "stop" }
    ];
    const provider = new FakeProvider([textOnly, toolCallEvents("finish", "finish_test", { answer: "real result" })]);
    const { runtime: agent } = runtime(provider);

    const result = await agent.start(task(), { topic: "x" }, project).result;
    expect(result.value.answer).toBe("real result");
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1].tools).toEqual([]);
    expect(provider.requests[1].toolChoice).toEqual({ specific: "finish_test" });
  });

  it("does not globally require an ordinary tool call in every assistant turn", async () => {
    const provider = new FakeProvider([toolCallEvents("finish", "finish_test", { answer: "done" })]);
    const { runtime: agent } = runtime(provider);

    await agent.start(task(), { topic: "x" }, project).result;

    const prompt = JSON.stringify(provider.requests[0].messages);
    expect(prompt).not.toContain("Every assistant turn must call at least one available tool");
    expect(prompt).toContain("不要仅为满足协议而调用无关工具");
  });

  it("accepts an explicit auto fallback for canonical required-tool semantics", async () => {
    const provider = new FakeProvider([toolCallEvents("finish", "finish_test", { answer: "done" })]);
    const nativeCapabilities = provider.capabilities();
    provider.capabilities = () => ({
      ...nativeCapabilities,
      toolChoice: new Set(["auto"]),
      toolChoiceFallback: { required: "auto", specific: "auto" }
    });
    const requiredTask = { ...task(), providerRequirements: ["native-tools", "required-tool-choice"] };
    const { runtime: agent } = runtime(provider);

    await expect(agent.start(requiredTask, { topic: "x" }, project).result).resolves.toMatchObject({
      value: { answer: "done" }
    });
    expect(provider.requests[0].toolChoice).toBe("required");
  });

  it.each([
    ["response-start", "deadline", "response-start"],
    ["stream-idle", "deadline", "stream-idle"],
    ["provider-network", "provider-network", undefined],
    ["provider-contract", "provider-contract", undefined],
    ["cancelled", "cancelled", undefined],
    ["authentication", "authentication", undefined],
    ["rate-limit", "rate-limit", undefined]
  ] as const)("maps Provider transport category %s without collapsing it", async (providerCode, runtimeCode, deadlinePhase) => {
    const provider = new FakeProvider([[
      { type: "transport-error", error: { code: providerCode, message: "content-free failure", retryable: false } }
    ]]);
    const { runtime: agent } = runtime(provider);

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({
      code: runtimeCode,
      ...(deadlinePhase ? { deadlinePhase } : {})
    });
  });

  it("allows more than eight ordinary tool turns and finalizes after the sixteenth", async () => {
    const responses = [
      ...Array.from({ length: 16 }, (_, index) => toolCallEvents(`read-${index}`, "read_context", { query: `q-${index}` })),
      toolCallEvents("finish", "finish_test", { answer: "bounded result" })
    ];
    const provider = new FakeProvider(responses);
    const { runtime: agent } = runtime(provider);

    await expect(agent.start(task(), { topic: "x" }, project).result).resolves.toMatchObject({
      value: { answer: "bounded result" }
    });

    expect(provider.requests).toHaveLength(17);
    expect(provider.requests[8].tools).toHaveLength(1);
    expect(provider.requests[15].tools).toHaveLength(1);
    expect(provider.requests[16].tools).toEqual([]);
    expect(provider.requests[16].toolChoice).toEqual({ specific: "finish_test" });
    expect(JSON.stringify(provider.requests[16].messages)).toContain("停止探索");
  });

  it("rejects previously granted tools during terminal repair without executing them", async () => {
    const provider = new FakeProvider([
      toolCallEvents("read", "read_context", { query: "lake" }),
      toolCallEvents("late", "read_context", { query: "bell" }),
      toolCallEvents("finish", "finish_test", { answer: "done" })
    ]);
    const tool = readTool();
    const { runtime: agent } = runtime(provider, new MemoryExecutionJournal(), tool);
    const profile = task();
    profile.turns.maxToolTurns = 1;
    profile.turns.maxTerminalAttempts = 2;

    const outcome = await agent.start(profile, { topic: "x" }, project).result;

    expect(tool.run).toHaveBeenCalledTimes(1);
    expect(outcome.value.answer).toBe("done");
    expect(provider.requests[2].tools).toEqual([]);
    expect(provider.requests[2].messages).toContainEqual(
      expect.objectContaining({ role: "tool", callId: "late", status: "rejected" })
    );
  });

  it("fails after three terminal-only responses omit the primary terminal call", async () => {
    const textOnly = (text: string): ProviderEvent[] => [
      { type: "response-start" },
      { type: "block-start", index: 0, block: "text" },
      { type: "text-delta", index: 0, text },
      { type: "block-end", index: 0 },
      { type: "response-end", finishReason: "stop" }
    ];
    const provider = new FakeProvider([
      textOnly("ready but not terminal"),
      textOnly("first refusal"),
      textOnly("second refusal"),
      textOnly("third refusal")
    ]);
    const { runtime: agent } = runtime(provider);

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({
      code: "provider-contract",
      message: "Model did not call the primary terminal action within the bounded repair attempts"
    });

    expect(provider.requests).toHaveLength(4);
    expect(provider.requests.slice(1).every((candidate) => candidate.tools.length === 0)).toBe(true);
    expect(provider.requests.slice(1).every((candidate) => JSON.stringify(candidate.toolChoice) === JSON.stringify({ specific: "finish_test" }))).toBe(true);
  });

  it("counts an invalid primary terminal call toward the terminal repair budget", async () => {
    const provider = new FakeProvider(Array.from(
      { length: 3 },
      (_, index) => toolCallEvents(`invalid-terminal-${index}`, "finish_test", { answer: "" })
    ));
    const { runtime: agent } = runtime(provider);

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({
      code: "provider-contract",
      message: "Model did not call the primary terminal action within the bounded repair attempts"
    });

    expect(provider.requests).toHaveLength(3);
    expect(provider.requests.slice(1).every((candidate) => candidate.tools.length === 0)).toBe(true);
    expect(provider.requests.slice(1).every(
      (candidate) => JSON.stringify(candidate.toolChoice) === JSON.stringify({ specific: "finish_test" })
    )).toBe(true);
  });

  it("counts a mixed primary terminal call toward the terminal repair budget", async () => {
    const mixed = (suffix: number): ProviderEvent[] => [
      { type: "response-start" },
      { type: "block-start", index: 0, block: "tool-call" },
      { type: "tool-call-start", index: 0, callId: `read-${suffix}`, toolName: "read_context" },
      { type: "tool-arguments-delta", index: 0, raw: '{"query":"x"}' },
      { type: "block-end", index: 0 },
      { type: "block-start", index: 1, block: "tool-call" },
      { type: "tool-call-start", index: 1, callId: `terminal-${suffix}`, toolName: "finish_test" },
      { type: "tool-arguments-delta", index: 1, raw: '{"answer":"mixed"}' },
      { type: "block-end", index: 1 },
      { type: "response-end", finishReason: "tool_calls" }
    ];
    const provider = new FakeProvider([mixed(1), mixed(2), mixed(3)]);
    const { runtime: agent } = runtime(provider);

    await expect(agent.start(task(), { topic: "x" }, project).result).rejects.toMatchObject({
      code: "provider-contract",
      message: "Model did not call the primary terminal action within the bounded repair attempts"
    });

    expect(provider.requests).toHaveLength(3);
    expect(provider.requests.slice(1).every((candidate) => candidate.tools.length === 0)).toBe(true);
    expect(provider.requests.slice(1).every(
      (candidate) => JSON.stringify(candidate.toolChoice) === JSON.stringify({ specific: "finish_test" })
    )).toBe(true);
  });

  it("aggregates usage across every Provider request", async () => {
    const provider = new FakeProvider([
      toolCallEvents("read", "read_context", { query: "x" }),
      toolCallEvents("finish", "finish_test", { answer: "done" })
    ]);
    const { runtime: agent } = runtime(provider);

    const outcome = await agent.start(task(), { topic: "x" }, project).result;

    expect(outcome.diagnostics.usage).toEqual({ inputTokens: 20, outputTokens: 10, totalTokens: 30, providerRequests: 2 });
  });

  it("supports cancellation and emits one terminal activity event", async () => {
    const provider = new FakeProvider([[{ type: "response-start" }]]);
    const { runtime: agent } = runtime(provider);
    const handle = agent.start(task(), { topic: "x" }, project);
    const events: string[] = [];
    handle.subscribe((event) => events.push(event.type));
    handle.cancel("stop");

    await expect(handle.result).rejects.toMatchObject({ code: "cancelled" });
    expect(events.filter((event) => event === "invocation/completed")).toHaveLength(1);
  });

  it("emits exactly one terminal activity event when input parsing fails", async () => {
    const { runtime: agent } = runtime(new FakeProvider([]));
    const handle = agent.start(task(), { topic: 42 } as never, project);
    const events: string[] = [];
    handle.subscribe((event) => events.push(event.type));

    await expect(handle.result).rejects.toBeDefined();
    expect(events.filter((event) => event === "invocation/completed")).toHaveLength(1);
  });

  it("emits exactly one terminal activity event when the initial journal write fails", async () => {
    const journal = {
      append: vi.fn(async () => { throw new Error("journal unavailable"); }),
      read: vi.fn(async () => [])
    };
    const { runtime: agent } = runtime(new FakeProvider([]), journal);
    const handle = agent.start(task(), { topic: "x" }, project);
    const events: string[] = [];
    handle.subscribe((event) => events.push(event.type));

    await expect(handle.result).rejects.toMatchObject({ code: "provider-contract" });
    expect(events.filter((event) => event === "invocation/completed")).toHaveLength(1);
  });

  it("preserves cancellation while a Provider stream stops without a response-end", async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const provider = new FakeProvider([[{ type: "response-start" }]]);
    provider.stream = async function* (request, context) {
      this.requests.push(structuredClone(request));
      yield { type: "response-start" };
      await waiting;
      if (context.signal.aborted) return;
    };
    const { runtime: agent, journal } = runtime(provider);
    const handle = agent.start(task(), { topic: "x" }, project);
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));

    handle.cancel("stop streaming");
    release();

    await expect(handle.result).rejects.toMatchObject({ code: "cancelled", message: "stop streaming" });
    expect((await journal.read("id-1")).some((event) => event.type === "assistant/completed")).toBe(false);
  });

  it("property: settles every remaining call ID when cancellation interrupts generated batches", async () => {
    for (const count of [2, 3, 5]) {
      const callIds = Array.from({ length: count }, (_, index) => `cancel-${count}-${index}`);
      const calls: ProviderEvent[] = [
        { type: "response-start" },
        ...callIds.flatMap((callId, index): ProviderEvent[] => [
          { type: "block-start", index, block: "tool-call" },
          { type: "tool-call-start", index, callId, toolName: "read_context" },
          { type: "tool-arguments-delta", index, raw: JSON.stringify({ query: callId }) },
          { type: "block-end", index }
        ]),
        { type: "response-end", finishReason: "tool_calls" }
      ];
      let started!: () => void;
      let release!: () => void;
      const toolStarted = new Promise<void>((resolve) => { started = resolve; });
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const run = vi.fn(async () => {
        started();
        await waiting;
        throw new Error("aborted");
      });
      const provider = new FakeProvider([calls]);
      const { runtime: agent, journal } = runtime(provider, new MemoryExecutionJournal(), readTool(run));
      const handle = agent.start(task(), { topic: "x" }, project);
      await toolStarted;

      handle.cancel("stop tools");
      release();

      await expect(handle.result).rejects.toMatchObject({ code: "cancelled" });
      const results = (await journal.read("id-1"))
        .filter((event) => event.type === "tool/completed")
        .map((event) => event.payload as { callId: string; status: string });
      expect(results.map((result) => result.callId)).toEqual(callIds);
      expect(results.map((result) => result.status)).toEqual(["cancelled", ...callIds.slice(1).map(() => "skipped")]);
    }
  });

  it("does not record ok when a tool returns normally after cancellation", async () => {
    let started!: () => void;
    let release!: () => void;
    const toolStarted = new Promise<void>((resolve) => { started = resolve; });
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const run = vi.fn(async () => {
      started();
      await waiting;
      return { excerpt: "late result" };
    });
    const provider = new FakeProvider([toolCallEvents("late", "read_context", { query: "x" })]);
    const { runtime: agent, journal } = runtime(provider, new MemoryExecutionJournal(), readTool(run));
    const handle = agent.start(task(), { topic: "x" }, project);
    await toolStarted;

    handle.cancel("stop late result");
    release();

    await expect(handle.result).rejects.toMatchObject({ code: "cancelled" });
    const results = (await journal.read("id-1")).filter((event) => event.type === "tool/completed");
    expect(results).toHaveLength(1);
    expect(results[0].payload).toEqual(expect.objectContaining({ callId: "late", status: "cancelled" }));
  });

  it("does not record a validation rejection when validation returns after cancellation", async () => {
    let started!: () => void;
    let release!: () => void;
    const validationStarted = new Promise<void>((resolve) => { started = resolve; });
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const run = vi.fn(async () => ({ excerpt: "never" }));
    const tool = readTool(run);
    tool.validate = async () => {
      started();
      await waiting;
      return { ok: false, code: "late", message: "late rejection", retryableByModel: true };
    };
    const provider = new FakeProvider([toolCallEvents("late-validation", "read_context", { query: "x" })]);
    const { runtime: agent, journal } = runtime(provider, new MemoryExecutionJournal(), tool);
    const handle = agent.start(task(), { topic: "x" }, project);
    await validationStarted;

    handle.cancel("stop validation");
    release();

    await expect(handle.result).rejects.toMatchObject({ code: "cancelled" });
    expect(run).not.toHaveBeenCalled();
    const results = (await journal.read("id-1")).filter((event) => event.type === "tool/completed");
    expect(results).toHaveLength(1);
    expect(results[0].payload).toEqual(expect.objectContaining({ callId: "late-validation", status: "cancelled" }));
  });

  it("does not commit terminal success when cancellation arrives before completion", async () => {
    let terminalProposed!: () => void;
    let release!: () => void;
    const proposed = new Promise<void>((resolve) => { terminalProposed = resolve; });
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const journal = new MemoryExecutionJournal();
    const append = journal.append.bind(journal);
    journal.append = async (event) => {
      await append(event);
      if (event.type === "terminal/proposed") {
        terminalProposed();
        await waiting;
      }
    };
    const provider = new FakeProvider([toolCallEvents("finish", "finish_test", { answer: "too late" })]);
    const { runtime: agent } = runtime(provider, journal);
    const handle = agent.start(task(), { topic: "x" }, project);
    await proposed;

    handle.cancel("stop before completion");
    release();

    await expect(handle.result).rejects.toMatchObject({ code: "cancelled" });
    const completed = (await journal.read("id-1")).filter((event) => event.type === "invocation/completed");
    expect(completed).toHaveLength(1);
    expect(completed[0].payload).toEqual({ status: "cancelled", code: "cancelled" });
  });

  it("replays deterministically from the same Fake Provider event sequence", async () => {
    const responses = [toolCallEvents("finish", "finish_test", { answer: "same" })];
    const first = runtime(new FakeProvider(responses));
    const second = runtime(new FakeProvider(responses));

    const [a, b] = await Promise.all([
      first.runtime.start(task(), { topic: "x" }, project).result,
      second.runtime.start(task(), { topic: "x" }, project).result
    ]);
    expect(a).toEqual(b);
    expect(await first.journal.read(a.diagnostics.invocationId)).toEqual(await second.journal.read(b.diagnostics.invocationId));
  });
});

describe("MemoryExecutionJournal", () => {
  it("isolates invocations, enforces contiguous sequence numbers, and returns clones", async () => {
    const journal = new MemoryExecutionJournal();
    const event = {
      eventId: "event-1",
      invocationId: "invocation-a",
      sequence: 1,
      version: 1,
      occurredAt: "2026-08-30T00:00:00.000Z",
      type: "invocation/started",
      payload: { taskId: "task" }
    };
    await journal.append(event);
    await journal.append({ ...event, eventId: "event-2", invocationId: "invocation-b" });

    const firstRead = await journal.read("invocation-a");
    expect(firstRead).toHaveLength(1);
    (firstRead[0].payload as { taskId: string }).taskId = "mutated";
    expect((await journal.read("invocation-a"))[0].payload).toEqual({ taskId: "task" });

    await expect(journal.append({ ...event, eventId: "event-3", sequence: 3 })).rejects.toThrow("Journal sequence must follow 1");
  });
});
