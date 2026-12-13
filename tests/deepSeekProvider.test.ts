import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AgentRuntime,
  DeepSeekChatAdapter,
  MemoryExecutionJournal,
  OpenAICompatibleChatAdapter,
  defineSchema,
  deepSeekCapabilities,
  estimateOpenAICompatibleTokens,
  type CanonicalRequest,
  type CostAccumulator,
  type ProviderCallContext,
  type ProviderEvent,
  type ProviderProgress,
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

function context(controller = new AbortController()): ProviderCallContext & { tracking: ReturnType<typeof trackers> } {
  const tracking = trackers();
  return {
    invocationId: "invocation",
    requestId: "request",
    attempt: 1,
    signal: controller.signal,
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

async function collect(
  adapter: DeepSeekChatAdapter | OpenAICompatibleChatAdapter,
  callContext = context(),
  input: CanonicalRequest = request
): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of adapter.stream(input, callContext)) events.push(event);
  return events;
}

describe("DeepSeekChatAdapter", () => {
  it.each([
    { name: "tool after DONE", afterDone: true, tail: { choices: [{ delta: { tool_calls: [{ index: 1, id: "late", function: { name: "read_context", arguments: "{}" } }] } }] } },
    { name: "text after finish", afterDone: false, tail: { choices: [{ delta: { content: "late" } }] } },
    { name: "arguments after finish", afterDone: false, tail: { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] } }] } },
    { name: "duplicate finish", afterDone: false, tail: { choices: [{ delta: {}, finish_reason: "tool_calls" }] } },
    { name: "duplicate DONE", afterDone: true, tail: "[DONE]" }
  ].flatMap((sample) => [true, false].map((splitChunks) => ({ ...sample, splitChunks }))))("rejects $name atomically (split chunks: $splitChunks)", async ({ afterDone, tail, splitChunks }) => {
    const first = { choices: [{ delta: { tool_calls: [{ index: 0, id: "read", function: { name: "read_context", arguments: "{}" } }] }, finish_reason: "tool_calls" }] };
    const frames = [first, ...(afterDone ? ["[DONE]"] : []), tail, ...(!afterDone ? ["[DONE]"] : [])];
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new ReadableStream({
      start(controller) {
        const encoded = frames.map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`);
        for (const chunk of splitChunks ? encoded : [encoded.join("")]) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      }
    }), { headers: { "content-type": "text/event-stream" } }));
    const adapter = new DeepSeekChatAdapter({ baseURL: "https://example.invalid", model: "deepseek-chat", apiKey: "synthetic" }, fetcher);
    const events = await collect(adapter);
    expect(events).toEqual([{ type: "transport-error", error: expect.objectContaining({ code: "provider-contract", retryable: false }) }]);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("classifies HTTP 402 as billing and does not retry or expose the response body", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("private billing response", { status: 402 }));
    const adapter = new DeepSeekChatAdapter({ baseURL: "https://example.invalid", model: "deepseek-v4-pro", apiKey: "secret", maxRetries: 3 }, fetcher);
    const events = await collect(adapter, context(), { ...request, model: "deepseek-v4-pro" });
    expect(events).toEqual([{ type: "transport-error", error: {
      code: "billing", message: "Model provider payment required (402): check account balance and billing", retryable: false
    } }]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(JSON.stringify(events)).not.toContain("private billing response");
  });

  it("does not recount unchanged messages when tools and an earlier message both change", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => sse(
      { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 20_000, completion_tokens: 1, total_tokens: 20_001 } },
      "[DONE]"
    ));
    const adapter = new DeepSeekChatAdapter({ baseURL: "https://example.invalid", model: "deepseek-chat", apiKey: "test" }, fetcher);
    const original: CanonicalRequest = {
      ...request,
      messages: [
        { id: "first", role: "user", content: [{ type: "text", text: "旧".repeat(1_000) }] },
        { id: "middle", role: "user", content: [{ type: "text", text: "文".repeat(14_000) }] }
      ]
    };
    await collect(adapter, context(), original);
    const shortened: CanonicalRequest = {
      ...original, tools: [], messages: [
        { id: "first", role: "user", content: [{ type: "text", text: "摘要" }] },
        original.messages[1]
      ]
    };
    const measurement = await adapter.countTokens(shortened);
    expect(measurement.inputTokens).toBeLessThan(21_000);
    await collect(adapter, context(), shortened);
    const fullBody = String(fetcher.mock.calls.at(-1)?.[1]?.body);
    expect(measurement.inputTokens).toBeLessThanOrEqual(Buffer.byteLength(fullBody));
    const duplicated = await adapter.countTokens({ ...shortened, messages: [...shortened.messages, shortened.messages[1]] });
    expect(duplicated.inputTokens).toBeGreaterThanOrEqual(62_000);
  });

  it("delivers a two-hundred-thousand-character manuscript through the actual V4 request boundary", async () => {
    const manuscript = "纸城合成正文，章节交替。".repeat(17_000) + "全书末尾唯一标记🪶𠀀";
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(sse(
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "read", function: { name: "read_full_manuscript", arguments: "{}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 500, completion_tokens: 30, total_tokens: 530 } },
        "[DONE]"
      ))
      .mockResolvedValueOnce(sse(
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "done", function: { name: "finish", arguments: '{"answer":"ok"}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100_000, completion_tokens: 30, total_tokens: 100_030 } },
        "[DONE]"
      ));
    const adapter = new DeepSeekChatAdapter({ baseURL: "https://example.invalid", model: "deepseek-v4-pro", apiKey: "test", maxRetries: 0 }, fetcher);
    const empty = defineSchema("1", z.object({}).strict());
    const answer = defineSchema("1", z.object({ answer: z.string() }).strict());
    const runtime = new AgentRuntime({ provider: adapter, tools: [{
      name: "read_full_manuscript", version: "1", description: "Read complete manuscript", input: empty,
      output: defineSchema("1", z.object({ text: z.string() }).strict()),
      access: ["manuscript:read"], effect: "none", authority: "observe", approval: "never",
      parallelSafety: "parallel-safe", idempotency: "idempotent", repeatability: "repeatable",
      run: async () => ({ text: manuscript })
    }], executionJournal: new MemoryExecutionJournal() });
    const handle = runtime.start({
      id: "long-manuscript", version: "1", input: empty, objective: "Read before completing.", instructions: [],
      context: { contributors: [], availableSources: [] },
      tools: [{ toolName: "read_full_manuscript", access: ["manuscript:read"], allowedEffects: ["none"] }],
      primaryTerminal: { name: "finish", description: "Finish", input: answer },
      providerRequirements: ["native-tools"], activityMappingKey: "test",
      turns: { maxToolTurns: 4, maxTerminalAttempts: 2, proseResponse: "finalize" }
    }, {}, { projectId: "synthetic", currentDocumentId: "document", currentDocumentRevision: 1 });
    await handle.result;
    expect(fetcher).toHaveBeenCalledTimes(2);
    const outbound = JSON.parse(String(fetcher.mock.calls[1][1]?.body));
    const result = outbound.messages.find((message: { role: string }) => message.role === "tool");
    expect(result.content).toContain(manuscript);
    expect(result.content).not.toContain("contentRef");
    expect(outbound.max_tokens).toBe(64_000);
  });

  it("assembles incremental arguments, multiple tools, text, usage, and finish reason", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(sse(
      { id: "response-1", choices: [{ delta: { content: "Checking." }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-a", function: { name: "read_context", arguments: "{\"q\":" } }] }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: "call-b", function: { name: "read_context", arguments: "{\"q\":\"b\"}" } }] }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"a\"}" } }] }, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28, prompt_cache_hit_tokens: 4, completion_tokens_details: { reasoning_tokens: 3 } } },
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
    expect(events).toContainEqual({ type: "usage", usage: expect.objectContaining({ inputTokens: 20, outputTokens: 8, totalTokens: 28, cacheReadTokens: 4, reasoningTokens: 3 }) });
    expect(events.at(-1)).toEqual({ type: "response-end", finishReason: "tool_calls" });
    expect(callContext.tracking.usage.providerRequests).toBe(1);
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.tool_choice).toBe("required");
    expect(body.thinking).toBeUndefined();
    expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(["read_context", "finish"]);
    expect(body.tools[0].function.strict).toBeUndefined();
    expect((fetcher.mock.calls[0]?.[1]?.headers as Record<string, string>).authorization).toBe("Bearer secret");

    const followUp = { ...request, requestId: "request-2", messages: [...request.messages, {
      id: "assistant-follow-up", role: "assistant" as const, completeness: "complete" as const,
      stop: "tool_calls" as const, provider: { provider: "deepseek", model: "deepseek-chat" },
      content: []
    }] };
    await expect(adapter.countTokens(followUp)).resolves.toMatchObject({
      source: "provider-usage-plus-delta"
    });
    const chineseFollowUp = {
      ...request,
      requestId: "request-3",
      messages: [...request.messages, {
        id: "user-chinese", role: "user" as const,
        content: [{ type: "text" as const, text: "湖".repeat(40_000) }]
      }]
    };
    const chineseMeasurement = await adapter.countTokens(chineseFollowUp);
    expect(chineseMeasurement.source).toBe("provider-usage-plus-delta");
    expect(chineseMeasurement.inputTokens).toBeGreaterThanOrEqual(120_020);
  });

  it("counts the complete outbound request before provider usage is available", async () => {
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "secret", maxRetries: 0
    }, vi.fn<typeof fetch>());
    const measured = await adapter.countTokens(request);

    expect(measured.source).toBe("estimate");
    expect(measured.inputTokens).toBeGreaterThan(Math.ceil(JSON.stringify(request.messages).length / 4));
    for (const sample of ["abc!?", "湖".repeat(8), "𠀀🙂🧭"]) {
      expect(estimateOpenAICompatibleTokens(sample)).toBe(Buffer.byteLength(sample, "utf8"));
    }
  });

  it("keeps runtime-generated context summaries below system authority", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(sse(
      { choices: [{ delta: { content: "完成" }, finish_reason: "stop" }] },
      "[DONE]"
    ));
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "secret", maxRetries: 0
    }, fetcher);
    const summarized = {
      ...request,
      messages: [
        request.messages[0],
        { id: "summary", role: "context-summary" as const, content: [{ type: "text" as const, text: "低权威摘要" }] }
      ]
    };

    await collect(adapter, context(), summarized);
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.messages).toEqual([
      { role: "system", content: "Help the author." },
      { role: "user", content: "低权威摘要" }
    ]);
  });

  it("maps DeepSeek V4 Pro required and specific choices to auto without disabling thinking", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => sse(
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
    const requiredBody = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(requiredBody.tool_choice).toBe("auto");
    expect(requiredBody.thinking).toBeUndefined();
    expect(adapter.capabilities("deepseek-v4-pro").toolChoice).toEqual(new Set(["auto", "none"]));
    expect(adapter.capabilities("deepseek-v4-pro").toolChoiceFallback).toEqual({ required: "auto", specific: "auto" });

    const specificEvents: ProviderEvent[] = [];
    for await (const event of adapter.stream({
      ...v4Request,
      toolChoice: { specific: "finish" }
    }, context())) specificEvents.push(event);

    expect(specificEvents.at(-1)).toEqual({ type: "response-end", finishReason: "tool_calls" });
    const specificBody = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
    expect(specificBody.tool_choice).toBe("auto");
    expect(specificBody.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(["finish"]);
    expect(specificBody.thinking).toBeUndefined();
  });

  it("returns DeepSeek reasoning_content in the next assistant message without exposing it as text", async () => {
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
    const continuation: CanonicalRequest = {
      ...request,
      model: "deepseek-v4-pro",
      messages: [
        ...request.messages,
        {
          id: "assistant",
          role: "assistant",
          completeness: "complete",
          stop: "tool_calls",
          provider: { provider: "deepseek", model: "deepseek-v4-pro" },
          content: [
            { type: "reasoning", value: "private-continuation" },
            { type: "tool_call", callId: "read-call", toolName: "read_context", rawInput: "{}", parsedInput: {}, completeness: "complete" }
          ]
        },
        { id: "tool", role: "tool", callId: "read-call", toolName: "read_context", status: "ok", content: [{ type: "json", value: {} }] }
      ]
    };

    for await (const event of adapter.stream(continuation, context())) void event;

    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    const assistant = body.messages.find((message: { role: string }) => message.role === "assistant");
    expect(assistant).toMatchObject({
      role: "assistant",
      content: null,
      reasoning_content: "private-continuation",
      tool_calls: [expect.objectContaining({ id: "read-call" })]
    });
    expect(JSON.stringify(assistant.content)).not.toContain("private-continuation");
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

  it("discards an interrupted partial attempt without retrying or leaking its events", async () => {
    const reasoningLog = vi.fn();
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(sse({ id: "partial", choices: [{ delta: { reasoning_content: "partial-debug-reasoning", content: "must-not-leak" }, finish_reason: null }] }))
      .mockResolvedValueOnce(sse(
        { id: "complete", choices: [{ delta: { tool_calls: [{ index: 0, id: "finish-call", function: { name: "finish", arguments: "{\"answer\":\"ok\"}" } }] }, finish_reason: "tool_calls" }] },
        "[DONE]"
      ));
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 1,
      retryBaseMs: 1,
      reasoningLog
    }, fetcher);
    const callContext = context();

    const events = await collect(adapter, callContext);

    expect(fetcher).toHaveBeenCalledOnce();
    expect(callContext.tracking.usage.providerRequests).toBe(1);
    expect(callContext.attempt).toBe(1);
    expect(events).not.toContainEqual(expect.objectContaining({ providerResponseId: "partial" }));
    expect(JSON.stringify(events)).not.toContain("must-not-leak");
    expect(events).toEqual([{ type: "transport-error", error: expect.objectContaining({ code: "provider-contract", retryable: false }) }]);
    expect(reasoningLog).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed",
      errorCode: "provider-contract",
      reasoningContent: "partial-debug-reasoning"
    }));
  });

  it("does not retry after HTTP response headers and redacts authentication details", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("busy", { status: 429, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    const adapter = new DeepSeekChatAdapter({ baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "secret", maxRetries: 2, retryBaseMs: 1 }, fetcher);
    const callContext = context();
    await expect(collect(adapter, callContext)).resolves.toEqual([{
      type: "transport-error",
      error: expect.objectContaining({ code: "rate-limit", retryable: false })
    }]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(callContext.tracking.usage.providerRequests).toBe(1);

    const unavailable = new DeepSeekChatAdapter({ baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "secret", maxRetries: 2, retryBaseMs: 1 }, fetcher);
    await expect(collect(unavailable)).resolves.toEqual([{
      type: "transport-error",
      error: expect.objectContaining({ code: "provider", retryable: false })
    }]);
    expect(fetcher).toHaveBeenCalledTimes(2);

    const denied = new DeepSeekChatAdapter({ baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "never-print-this", maxRetries: 2 }, vi.fn<typeof fetch>().mockResolvedValue(new Response("denied never-print-this", { status: 401 })));
    const deniedEvents = await collect(denied);
    expect(deniedEvents).toEqual([{ type: "transport-error", error: { code: "authentication", message: "Model provider rejected the configured API key", retryable: false } }]);
    expect(JSON.stringify(deniedEvents)).not.toContain("never-print-this");
  });

  it("retries a network failure before response start", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("synthetic connection failure"))
      .mockResolvedValueOnce(sse(
        { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] },
        "[DONE]"
      ));
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 1,
      retryBaseMs: 1
    }, fetcher);

    const events = await collect(adapter);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(events.at(-1)).toEqual({ type: "response-end", finishReason: "stop" });
  });

  it("classifies an exhausted pre-stream network failure", async () => {
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 0
    }, vi.fn<typeof fetch>().mockRejectedValue(new Error("synthetic connection failure")));

    await expect(collect(adapter)).resolves.toEqual([{
      type: "transport-error",
      error: expect.objectContaining({ code: "provider-network", retryable: true })
    }]);
  });

  it("classifies response-start timeout without retrying", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 2,
      responseStartTimeoutMs: 5
    }, fetcher);

    const events = await collect(adapter);

    expect(fetcher).toHaveBeenCalledOnce();
    expect(events).toEqual([{ type: "transport-error", error: expect.objectContaining({ code: "response-start", retryable: false }) }]);
  });

  it("classifies first-chunk and mid-stream idle without retrying", async () => {
    const idle = () => new ReadableStream<Uint8Array>({ cancel() { return undefined; } });
    const midStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"reasoning_content":"partial"},"finish_reason":null}]}\n\n'));
      },
      cancel() { return undefined; }
    });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(idle()))
      .mockResolvedValueOnce(new Response(midStream));
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 2,
      streamIdleTimeoutMs: 5
    }, fetcher);

    const firstChunk = await collect(adapter);
    const middle = await collect(adapter);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(firstChunk).toEqual([{ type: "transport-error", error: expect.objectContaining({ code: "stream-idle", retryable: false }) }]);
    expect(middle).toEqual([{ type: "transport-error", error: expect.objectContaining({ code: "stream-idle", retryable: false }) }]);
    expect(JSON.stringify(middle)).not.toContain("partial");
  });

  it("allows a response to run longer than 60 seconds while chunks keep arriving", async () => {
    vi.useFakeTimers();
    try {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"a"},"finish_reason":null}]}\n\n'));
          setTimeout(() => controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"b"},"finish_reason":null}]}\n\n')), 40_000);
          setTimeout(() => {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"c"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
            controller.close();
          }, 80_000);
        }
      });
      const adapter = new DeepSeekChatAdapter({
        baseURL: "https://api.deepseek.com",
        model: "deepseek-chat",
        apiKey: "secret",
        maxRetries: 0,
        streamIdleTimeoutMs: 60_000
      }, vi.fn<typeof fetch>().mockResolvedValue(new Response(stream)));

      const pending = collect(adapter);
      await vi.advanceTimersByTimeAsync(40_000);
      await vi.advanceTimersByTimeAsync(40_000);
      const events = await pending;

      expect(events.at(-1)).toEqual({ type: "response-end", finishReason: "stop" });
      expect(events).toContainEqual({ type: "reasoning-delta", index: 0, value: "a" });
      expect(events).toContainEqual({ type: "reasoning-delta", index: 0, value: "b" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports content-free waiting, reasoning, responding, and completed progress", async () => {
    const reasoningLog = vi.fn();
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 0,
      reasoningLog
    }, vi.fn<typeof fetch>().mockResolvedValue(sse(
      { choices: [{ delta: { reasoning_content: "private-thought" }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call", function: { name: "finish", arguments: '{"answer":"private-argument"}' } }] }, finish_reason: "tool_calls" }] },
      "[DONE]"
    )));
    const callContext = context();
    const progress: unknown[] = [];
    callContext.onProgress = (event) => progress.push(event);

    await collect(adapter, callContext);

    expect(progress.map((event) => (event as { phase: string }).phase)).toEqual([
      "waiting", "reasoning", "responding", "completed"
    ]);
    expect(JSON.stringify(progress)).not.toContain("private-thought");
    expect(JSON.stringify(progress)).not.toContain("private-argument");
    expect(reasoningLog).toHaveBeenCalledWith(expect.objectContaining({
      status: "completed",
      finishReason: "tool_calls",
      reasoningContent: "private-thought"
    }));
    expect(JSON.stringify(reasoningLog.mock.calls)).not.toContain("private-argument");
  });

  it("does not manufacture progress heartbeats while the stream is actually idle", async () => {
    vi.useFakeTimers();
    try {
      const adapter = new DeepSeekChatAdapter({
        baseURL: "https://api.deepseek.com",
        model: "deepseek-chat",
        apiKey: "secret",
        maxRetries: 0,
        streamIdleTimeoutMs: 5_000
      }, vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
        cancel() { return undefined; }
      }))));
      const callContext = context();
      const progress: ProviderProgress[] = [];
      callContext.onProgress = (event) => progress.push(event);

      const pending = collect(adapter, callContext);
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(pending).resolves.toEqual([{
        type: "transport-error",
        error: expect.objectContaining({ code: "stream-idle", retryable: false })
      }]);
      expect(progress).toEqual([{ phase: "waiting", elapsedMs: 0 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a response truncated after streaming starts", async () => {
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

    expect(fetcher).toHaveBeenCalledOnce();
    expect(callContext.tracking.usage).toMatchObject({ providerRequests: 1, inputTokens: 4, outputTokens: 2, totalTokens: 6 });
    expect(events).toEqual([{ type: "transport-error", error: expect.objectContaining({ code: "provider-contract", retryable: false }) }]);
  });

  it("honors cancellation during streaming", async () => {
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
      activityMappingKey: "test",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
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
      activityMappingKey: "test",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    }, { answer: "input" }, { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 });

    await expect(handle.result).rejects.toMatchObject({
      code: "authentication",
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
      activityMappingKey: "test",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    }, {}, { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 });

    await expect(handle.result).rejects.toMatchObject({
      code: "authentication",
      providerUsage: { providerRequests: 2, inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      estimatedCostUsd: 0.000008
    });
  });

  it("accounts usage from a complete attempt rejected during event assembly without retrying", async () => {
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

    const handle = runtime.start({
      id: "assembly-retry-accounting",
      version: "1",
      input: schema,
      objective: "Finish.",
      instructions: [],
      context: { contributors: [], availableSources: [] },
      tools: [],
      primaryTerminal: { name: "finish", description: "Finish", input: schema },
      providerRequirements: ["native-tools", "required-tool-choice"],
      activityMappingKey: "test",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    }, { answer: "input" }, { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 });

    await expect(handle.result).rejects.toMatchObject({
      code: "provider-contract",
      providerUsage: {
        providerRequests: 1,
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6
      }
    });
    expect(fetcher).toHaveBeenCalledOnce();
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
