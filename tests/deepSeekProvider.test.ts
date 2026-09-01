import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AgentRuntime,
  DeepSeekChatAdapter,
  MemoryExecutionJournal,
  OpenAICompatibleChatAdapter,
  defineSchema,
  deepSeekCapabilities,
  type CanonicalRequest,
  type CostAccumulator,
  type ProviderCallContext,
  type ProviderEvent,
  type ProviderUsage,
  type UsageAccumulator
} from "../src/runtime";

const request: CanonicalRequest = {
  invocationId: "invocation",
  requestId: "request",
  model: "deepseek-chat",
  messages: [
    { id: "system", role: "system", content: [{ type: "text", text: "Help the author." }] },
    { id: "user", role: "user", content: [{ type: "text", text: "Synthetic text only." }] }
  ],
  tools: [{ name: "read_context", description: "Read context", inputSchema: { type: "object", properties: {}, additionalProperties: false } }],
  primaryTerminal: { name: "finish", description: "Finish", inputSchema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false } },
  toolChoice: "required",
  maxOutputTokens: 512
};

function trackers() {
  const usage: ProviderUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, providerRequests: 0 };
  let cost: number | undefined;
  const usageAccumulator: UsageAccumulator = {
    addRequest: () => { usage.providerRequests += 1; },
    addUsage: (delta) => {
      usage.inputTokens += delta.inputTokens;
      usage.outputTokens += delta.outputTokens;
      usage.totalTokens += delta.totalTokens;
    },
    snapshot: () => ({ ...usage })
  };
  const costAccumulator: CostAccumulator = {
    addUsd: (amount) => { cost = (cost ?? 0) + amount; },
    snapshotUsd: () => cost
  };
  return { usage, usageAccumulator, costAccumulator, get cost() { return cost; } };
}

function context(controller = new AbortController(), deadline = Date.now() + 5_000): ProviderCallContext & { tracking: ReturnType<typeof trackers> } {
  const tracking = trackers();
  return {
    invocationId: "invocation",
    requestId: "request",
    attempt: 1,
    signal: controller.signal,
    deadline,
    resolvedCapabilities: deepSeekCapabilities(),
    usage: tracking.usageAccumulator,
    cost: tracking.costAccumulator,
    tracking
  };
}

function sse(...values: unknown[]): Response {
  const text = values.map((value) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function collect(adapter: DeepSeekChatAdapter | OpenAICompatibleChatAdapter, callContext = context()): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of adapter.stream(request, callContext)) events.push(event);
  return events;
}

describe("DeepSeekChatAdapter", () => {
  it("assembles incremental arguments, multiple tools, text, usage, and finish reason", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(sse(
      { id: "response-1", choices: [{ delta: { content: "Checking." }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-a", function: { name: "read_context", arguments: "{\"q\":" } }] }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: "call-b", function: { name: "read_context", arguments: "{\"q\":\"b\"}" } }] }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"a\"}" } }] }, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28, prompt_cache_hit_tokens: 4 } },
      "[DONE]"
    ));
    const adapter = new DeepSeekChatAdapter({ baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "secret", maxRetries: 0 }, fetcher);
    const callContext = context();

    const events = await collect(adapter, callContext);

    expect(events).toContainEqual({ type: "response-start", providerResponseId: "response-1" });
    expect(events.filter((event) => event.type === "tool-call-start")).toEqual([
      { type: "tool-call-start", index: 1, providerIndex: 0, callId: "call-a", toolName: "read_context" },
      { type: "tool-call-start", index: 2, providerIndex: 1, callId: "call-b", toolName: "read_context" }
    ]);
    expect(events.filter((event) => event.type === "tool-arguments-delta")).toEqual([
      { type: "tool-arguments-delta", index: 1, raw: "{\"q\":" },
      { type: "tool-arguments-delta", index: 2, raw: "{\"q\":\"b\"}" },
      { type: "tool-arguments-delta", index: 1, raw: "\"a\"}" }
    ]);
    expect(events).toContainEqual({ type: "usage", usage: expect.objectContaining({ inputTokens: 20, outputTokens: 8, totalTokens: 28, cacheReadTokens: 4 }) });
    expect(events.at(-1)).toEqual({ type: "response-end", finishReason: "tool_calls" });
    expect(callContext.tracking.usage.providerRequests).toBe(1);
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.thinking).toBeUndefined();
    expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(["read_context", "finish"]);
    expect(body.tools[0].function.strict).toBeUndefined();
    expect((fetcher.mock.calls[0]?.[1]?.headers as Record<string, string>).authorization).toBe("Bearer secret");
  });

  it("disables DeepSeek V4 Pro thinking mode for required tool choice", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(sse(
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "finish-call", function: { name: "finish", arguments: "{\"answer\":\"ok\"}" } }] }, finish_reason: "tool_calls" }] },
      "[DONE]"
    ));
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-v4-pro",
      apiKey: "secret",
      maxRetries: 0
    }, fetcher);

    const v4Request = { ...request, model: "deepseek-v4-pro" };
    const events: ProviderEvent[] = [];
    for await (const event of adapter.stream(v4Request, context())) events.push(event);

    expect(events.at(-1)).toEqual({ type: "response-end", finishReason: "tool_calls" });
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.tool_choice).toBe("required");
    expect(body.thinking).toEqual({ type: "disabled" });
  });

  it("preserves content-block order when text resumes after a tool call", async () => {
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 0
    }, vi.fn<typeof fetch>().mockResolvedValue(sse(
      { choices: [{ delta: { content: "before" }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call", function: { name: "read_context", arguments: "{}" } }] }, finish_reason: null }] },
      { choices: [{ delta: { content: "after" }, finish_reason: "tool_calls" }] },
      "[DONE]"
    )));

    const events = await collect(adapter);

    expect(events.filter((event) => event.type === "block-start")).toEqual([
      { type: "block-start", index: 0, block: "text" },
      { type: "block-start", index: 1, block: "tool-call" },
      { type: "block-start", index: 2, block: "text" }
    ]);
    expect(events.filter((event) => event.type === "text-delta")).toEqual([
      { type: "text-delta", index: 0, text: "before" },
      { type: "text-delta", index: 2, text: "after" }
    ]);
  });

  it("discards an interrupted partial attempt and retries without leaking its events", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(sse({ id: "partial", choices: [{ delta: { content: "must-not-leak" }, finish_reason: null }] }))
      .mockResolvedValueOnce(sse(
        { id: "complete", choices: [{ delta: { tool_calls: [{ index: 0, id: "finish-call", function: { name: "finish", arguments: "{\"answer\":\"ok\"}" } }] }, finish_reason: "tool_calls" }] },
        "[DONE]"
      ));
    const adapter = new DeepSeekChatAdapter({ baseURL: "https://api.deepseek.com/v1", model: "deepseek-chat", apiKey: "secret", maxRetries: 1, retryBaseMs: 1 }, fetcher);
    const callContext = context();

    const events = await collect(adapter, callContext);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(callContext.tracking.usage.providerRequests).toBe(2);
    expect(callContext.attempt).toBe(2);
    expect(events).not.toContainEqual(expect.objectContaining({ providerResponseId: "partial" }));
    expect(JSON.stringify(events)).not.toContain("must-not-leak");
    expect(events).toContainEqual({ type: "response-start", providerResponseId: "complete" });
  });

  it("retries 429 and 5xx responses but redacts authentication details", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("busy", { status: 429, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(sse(
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "finish-call", function: { name: "finish", arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
        "[DONE]"
      ));
    const adapter = new DeepSeekChatAdapter({ baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "secret", maxRetries: 2, retryBaseMs: 1 }, fetcher);
    const callContext = context();
    await collect(adapter, callContext);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(callContext.tracking.usage.providerRequests).toBe(3);

    const denied = new DeepSeekChatAdapter({ baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "never-print-this", maxRetries: 2 }, vi.fn<typeof fetch>().mockResolvedValue(new Response("denied never-print-this", { status: 401 })));
    const deniedEvents = await collect(denied);
    expect(deniedEvents).toEqual([{ type: "transport-error", error: { code: "authentication", message: "Model provider rejected the configured API key", retryable: false } }]);
    expect(JSON.stringify(deniedEvents)).not.toContain("never-print-this");
  });

  it("reports truncation only after retries are exhausted", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(sse(
        { id: "length", choices: [{ delta: { tool_calls: [{ index: 0, id: "call", function: { name: "read_context", arguments: "{" } }] }, finish_reason: "length" }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } },
        "[DONE]"
      ))
      .mockResolvedValueOnce(sse(
        { id: "partial", choices: [{ delta: { tool_calls: [{ index: 0, id: "call", function: { name: "read_context", arguments: "{" } }] }, finish_reason: null }] }
      ));
    const adapter = new DeepSeekChatAdapter({ baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "secret", maxRetries: 1, retryBaseMs: 1 }, fetcher);
    const callContext = context();

    const events = await collect(adapter, callContext);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(callContext.tracking.usage).toMatchObject({ providerRequests: 2, inputTokens: 4, outputTokens: 2, totalTokens: 6 });
    expect(events).toEqual([{ type: "transport-error", error: expect.objectContaining({ code: "provider-contract", retryable: true }) }]);
  });

  it("honors cancellation and deadline during streaming and retry waits", async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode("data: {\"id\":\"waiting\",\"choices\":[]}\n\n"));
      },
      cancel() { return undefined; }
    });
    const adapter = new DeepSeekChatAdapter({ baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "secret", maxRetries: 0 }, vi.fn<typeof fetch>().mockResolvedValue(new Response(stream)));
    const pending = collect(adapter, context(controller));
    await Promise.resolve();
    controller.abort(new Error("cancelled by test"));
    await expect(pending).rejects.toThrow("cancelled by test");

    const expired = context(new AbortController(), Date.now() - 1);
    await expect(collect(adapter, expired)).rejects.toThrow("Provider deadline exceeded");
  });

  it("keeps Provider request accounting when Runtime cancellation interrupts streaming", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"id":"waiting","choices":[]}\n\n'));
      },
      cancel() { return undefined; }
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(stream));
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "redacted",
      maxRetries: 0
    }, fetcher);
    const empty = defineSchema("1", z.object({}).strict());
    const runtime = new AgentRuntime({ provider: adapter, tools: [], executionJournal: new MemoryExecutionJournal() });
    const handle = runtime.start({
      id: "cancel-accounting",
      version: "1",
      input: empty,
      objective: "Finish.",
      instructions: [],
      context: { contributors: [], availableSources: [] },
      tools: [],
      primaryTerminal: { name: "finish", description: "Finish", input: empty },
      providerRequirements: ["native-tools", "required-tool-choice"],
      activityMappingKey: "test"
    }, {}, { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());

    handle.cancel("cancel live stream");

    await expect(handle.result).rejects.toMatchObject({
      code: "cancelled",
      providerUsage: { providerRequests: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    });
  });

  it("accounts completed usage when buffered event delivery is cancelled before the usage event", async () => {
    const controller = new AbortController();
    const callContext = context(controller);
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "redacted",
      maxRetries: 0
    }, vi.fn<typeof fetch>().mockResolvedValue(sse(
      {
        choices: [{ delta: { content: "complete" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }
      },
      "[DONE]"
    )));
    const iterator = adapter.stream(request, callContext)[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toMatchObject({ value: { type: "response-start" }, done: false });
    controller.abort(new Error("cancel buffered delivery"));
    await expect(iterator.next()).rejects.toThrow("cancel buffered delivery");

    expect(callContext.tracking.usage).toEqual({
      providerRequests: 1,
      inputTokens: 7,
      outputTokens: 3,
      totalTokens: 10
    });
  });

  it("accumulates estimated cost from Provider usage", async () => {
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 0,
      pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 2, cacheReadPerMillionUsd: 0.5 }
    }, vi.fn<typeof fetch>().mockResolvedValue(sse(
      { choices: [{ delta: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, prompt_cache_hit_tokens: 20 } },
      "[DONE]"
    )));
    const callContext = context();
    await collect(adapter, callContext);
    expect(callContext.tracking.cost).toBeCloseTo(0.00019, 8);
  });

  it("keeps Provider attempt accounting on a Runtime failure", async () => {
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "redacted",
      maxRetries: 0
    }, vi.fn<typeof fetch>().mockResolvedValue(new Response("denied", { status: 401 })));
    const runtime = new AgentRuntime({ provider: adapter, tools: [], executionJournal: new MemoryExecutionJournal() });
    const schema = defineSchema("1", z.object({ answer: z.string() }).strict());
    const handle = runtime.start({
      id: "provider-failure",
      version: "1",
      input: schema,
      objective: "Finish.",
      instructions: [],
      context: { contributors: [], availableSources: [] },
      tools: [],
      primaryTerminal: { name: "finish", description: "Finish", input: schema },
      providerRequirements: ["native-tools", "required-tool-choice"],
      activityMappingKey: "test"
    }, { answer: "input" }, { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 });

    await expect(handle.result).rejects.toMatchObject({
      code: "provider-contract",
      providerUsage: { providerRequests: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    });
  });

  it("keeps earlier successful request usage and cost when a later request fails", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(sse(
        {
          choices: [{
            delta: { tool_calls: [{ index: 0, id: "read", function: { name: "read_context", arguments: "{}" } }] },
            finish_reason: "tool_calls"
          }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
        },
        "[DONE]"
      ))
      .mockResolvedValueOnce(new Response("denied", { status: 401 }));
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "redacted",
      maxRetries: 0,
      pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 }
    }, fetcher);
    const empty = defineSchema("1", z.object({}).strict());
    const readTool = {
      name: "read_context",
      version: "1",
      description: "Read synthetic context",
      input: empty,
      output: empty,
      access: ["manuscript:read" as const],
      effect: "none" as const,
      authority: "observe" as const,
      approval: "never" as const,
      parallelSafety: "parallel-safe" as const,
      idempotency: "idempotent" as const,
      repeatability: "repeatable" as const,
      async run() { return {}; }
    };
    const runtime = new AgentRuntime({ provider: adapter, tools: [readTool], executionJournal: new MemoryExecutionJournal() });
    const handle = runtime.start({
      id: "later-provider-failure",
      version: "1",
      input: empty,
      objective: "Read, then finish.",
      instructions: [],
      context: { contributors: [], availableSources: [] },
      tools: [{ toolName: "read_context", access: ["manuscript:read"], allowedEffects: ["none"] }],
      primaryTerminal: { name: "finish", description: "Finish", input: empty },
      providerRequirements: ["native-tools", "required-tool-choice"],
      activityMappingKey: "test"
    }, {}, { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 });

    await expect(handle.result).rejects.toMatchObject({
      code: "provider-contract",
      providerUsage: { providerRequests: 2, inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      estimatedCostUsd: 0.000008
    });
  });

  it("accounts usage from a complete attempt rejected during event assembly", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(sse(
        {
          choices: [{ delta: { tool_calls: [{ id: "missing-index", function: { name: "finish", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
        },
        "[DONE]"
      ))
      .mockResolvedValueOnce(sse(
        {
          choices: [{ delta: { tool_calls: [{ index: 0, id: "terminal", function: { name: "finish", arguments: '{"answer":"ok"}' } }] }, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 }
        },
        "[DONE]"
      ));
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "redacted",
      maxRetries: 1,
      retryBaseMs: 1
    }, fetcher);
    const runtime = new AgentRuntime({ provider: adapter, tools: [], executionJournal: new MemoryExecutionJournal() });
    const schema = defineSchema("1", z.object({ answer: z.string() }).strict());

    const outcome = await runtime.start({
      id: "assembly-retry-accounting",
      version: "1",
      input: schema,
      objective: "Finish.",
      instructions: [],
      context: { contributors: [], availableSources: [] },
      tools: [],
      primaryTerminal: { name: "finish", description: "Finish", input: schema },
      providerRequirements: ["native-tools", "required-tool-choice"],
      activityMappingKey: "test"
    }, { answer: "input" }, { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 }).result;

    expect(outcome.diagnostics.usage).toEqual({
      providerRequests: 2,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15
    });
  });
});

describe("OpenAICompatibleChatAdapter capability resolution", () => {
  it("rejects an unsupported required-tool choice before sending", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const capabilities = deepSeekCapabilities();
    const adapter = new OpenAICompatibleChatAdapter({
      provider: "configured-openai-compatible",
      baseURL: "https://example.invalid/v1",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 0,
      capabilities: { ...capabilities, toolChoice: new Set(["auto"]), strictJsonSchema: "unsupported" }
    }, fetcher);

    const events = await collect(adapter);

    expect(fetcher).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: "transport-error", error: expect.objectContaining({ code: "capability", retryable: false }) }]);
  });
});
