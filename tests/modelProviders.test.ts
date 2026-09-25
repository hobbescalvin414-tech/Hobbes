import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentRuntime, MemoryExecutionJournal, defineSchema, type TaskProfile, type ToolDefinition } from "../src/runtime";
import type { JsonObject, JsonValue } from "../src/shared/json";
import type { ModelProvider } from "../src/shared/modelSettings";
import { createModelProvider, providerOptions, resolveModelProfile } from "../src/runtime/providers";
import type { CanonicalRequest, ProviderAdapter, ProviderCallContext, ProviderEvent, ProviderUsage } from "../src/runtime/types";

const models = { openai: "gpt-5.6-terra", anthropic: "claude-sonnet-5", qwen: "qwen3.7-plus", doubao: "doubao-seed-2-1-pro-260915", deepseek: "deepseek-v4-pro" };
function request(provider: ModelProvider): CanonicalRequest {
  return {
    invocationId: "synthetic", requestId: "one", model: models[provider],
    messages: [{ id: "system", role: "system", content: [{ type: "text", text: "Synthetic fixture only." }] }, { id: "user", role: "user", content: [{ type: "text", text: "虚构角色🌳" }] }],
    tools: [{ name: "lookup", description: "Read synthetic fact", inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false } }],
    primaryTerminal: { name: "finish", description: "Return synthetic result", inputSchema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false } },
    toolChoice: "required", maxOutputTokens: 1024
  };
}
function context(adapter: ProviderAdapter, controller = new AbortController()): ProviderCallContext {
  const total: ProviderUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, providerRequests: 0 };
  return {
    invocationId: "synthetic", requestId: "one", attempt: 1, signal: controller.signal,
    resolvedCapabilities: adapter.capabilities(adapter.model),
    usage: { addRequest: () => { total.providerRequests++; }, addUsage: (u) => { total.inputTokens += u.inputTokens; total.outputTokens += u.outputTokens; total.totalTokens += u.totalTokens; }, snapshot: () => ({ ...total }) },
    cost: { addUsd: () => {}, snapshotUsd: () => undefined }
  };
}
function sse(values: unknown[]): Response {
  return new Response(values.map((v) => `data: ${typeof v === "string" ? v : JSON.stringify(v)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
async function collect(adapter: ProviderAdapter, input: CanonicalRequest, ctx = context(adapter)): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of adapter.stream(input, ctx)) events.push(event);
  return events;
}
function setup(provider: ModelProvider, replies: Response[]) {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
    const response = replies.shift();
    if (!response) throw new Error("unexpected fixture request");
    return response;
  });
  const adapter = createModelProvider({ provider, model: models[provider], baseURL: "https://fixture.invalid/v1", apiKey: "synthetic-secret" }, fetcher);
  const body = (index = 0): JsonObject => JSON.parse(fetcher.mock.calls[index][1]!.body as string) as JsonObject;
  return { adapter, fetcher, body };
}
function continued(input: CanonicalRequest, events: ProviderEvent[]): CanonicalRequest {
  const opaque = events.find((event) => event.type === "opaque-block");
  if (!opaque || opaque.type !== "opaque-block") throw new Error("missing opaque fixture");
  return { ...input, requestId: "two", messages: [...input.messages,
    { id: "assistant", role: "assistant", provider: { provider: "fixture", model: input.model }, content: [{ type: "opaque", value: opaque.value }], completeness: "complete", stop: "tool_calls" },
    { id: "tool", role: "tool", callId: "call_1", toolName: "lookup", status: "ok", content: [{ type: "json", value: { fact: "green" } }] }
  ] };
}
const openaiItems: JsonValue[] = [
  { type: "reasoning", id: "r1", encrypted_content: "opaque+/=", summary: [] },
  { type: "message", id: "m1", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Checking.", annotations: [] }] },
  { type: "function_call", id: "f1", call_id: "call_1", name: "lookup", arguments: '{"key":"color"}', status: "completed" }
];
const openai = (items = openaiItems): Response => sse([{ type: "response.created", response: { id: "resp_1" } }, { type: "response.completed", response: { id: "resp_1", status: "completed", output: items, usage: { input_tokens: 12, output_tokens: 7, input_tokens_details: { cached_tokens: 4 } } } }]);
function anthropic(): Response {
  return sse([
    { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "private" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig+/=" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "Check." } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "call_1", name: "lookup", input: {} } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"key":' } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"color"}' } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
    { type: "message_stop" }
  ]);
}
function chat(encrypted = false): Response {
  return sse([
    { id: "chat_1", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "private-", ...(encrypted ? { encrypted_content: "opaque+" } : {}) } }] },
    { id: "chat_1", choices: [{ index: 0, delta: { reasoning_content: "summary", ...(encrypted ? { encrypted_content: "/=" } : {}), tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: '{"key":' } }] } }] },
    { id: "chat_1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"color"}' } }] }, finish_reason: "tool_calls" }] },
    { id: "chat_1", choices: [], usage: { prompt_tokens: 12, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 4 } } }, "[DONE]"
  ]);
}

describe("native model providers", () => {
  it("sends stable Responses thread identity with no Authorization header for a credential-free gateway", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => openai());
    const adapter = createModelProvider({ provider: "openai", model: "gpt-5.6-sol", baseURL: "https://gateway.example/v1", apiKey: "" }, fetcher);
    const input = { ...request("openai"), model: "gpt-5.6-sol" };
    const first = await collect(adapter, input);
    await collect(adapter, continued(input, first));
    const firstHeaders = new Headers(fetcher.mock.calls[0][1]?.headers);
    const nextHeaders = new Headers(fetcher.mock.calls[1][1]?.headers);
    expect(firstHeaders.has("authorization")).toBe(false);
    expect(firstHeaders.get("thread-id")).toBe(input.invocationId);
    expect(nextHeaders.get("thread-id")).toBe(input.invocationId);
    await collect(adapter, { ...input, requestId: "summary", primaryTerminal: { ...input.primaryTerminal, name: "return_context_summary" } });
    expect(new Headers(fetcher.mock.calls[2][1]?.headers).get("thread-id")).toBe(`${input.invocationId}:summary:summary`);
  });
  it.each(["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra"])("supports %s over a custom Responses endpoint with its separate input ceiling", async (model) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => openai());
    const adapter = createModelProvider({ provider: "openai", model, baseURL: "https://relay.example/v1", apiKey: "synthetic-relay-key" }, fetcher);
    const events = await collect(adapter, { ...request("openai"), model });
    expect(events.at(-1)).toMatchObject({ type: "response-end", finishReason: "tool_calls" });
    expect(fetcher.mock.calls[0][0]).toBe("https://relay.example/v1/responses");
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({ model, store: false, reasoning: { effort: "medium" } });
    const capabilities = adapter.capabilities(model);
    expect(capabilities.contextWindow - capabilities.maxOutputTokens).toBeLessThanOrEqual(922_000);
  });
  it("maintains explicit candidate profiles without treating unknown IDs as compatible", () => {
    expect(providerOptions.map((p) => p.id)).toEqual(["deepseek", "openai", "qwen", "doubao", "anthropic"]);
    expect(resolveModelProfile("openai", models.openai)?.contextWindow).toBe(1_050_000);
    expect(resolveModelProfile("qwen", models.qwen)?.outputLimitSource).toBe("application-budget");
    expect(resolveModelProfile("openai", "gpt-future")).toBeUndefined();
    expect(resolveModelProfile("openai", "toString")).toBeUndefined();
    expect(() => createModelProvider({ provider: "openai", model: "gpt-future", baseURL: "https://fixture.invalid", apiKey: "fixture" })).toThrow();
  });

  it("replays the complete OpenAI output with encryption and phase, without duplicate text or server storage", async () => {
    const { adapter, fetcher, body } = setup("openai", [openai(), openai()]);
    const input = request("openai");
    const events = await collect(adapter, input);
    expect(events.at(-1)).toEqual({ type: "response-end", finishReason: "tool_calls" });
    await collect(adapter, continued(input, events));
    expect(body().store).toBe(false);
    expect(body().include).toEqual(["reasoning.encrypted_content"]);
    expect(body(1).input).toEqual([
      { role: "system", content: "Synthetic fixture only." }, { role: "user", content: "虚构角色🌳" },
      ...openaiItems, { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ status: "ok", content: [{ type: "json", value: { fact: "green" } }] }) }
    ]);
    expect(fetcher.mock.calls[0][1]?.redirect).toBe("error");
    expect(JSON.stringify(events.filter((e) => e.type === "text-delta"))).not.toContain("opaque");
  });

  it("retains Anthropic block order and exact signature and joins adjacent tool results", async () => {
    const { adapter, body } = setup("anthropic", [anthropic(), anthropic()]);
    const input = request("anthropic");
    const events = await collect(adapter, input);
    expect(events.find((e) => e.type === "usage")).toMatchObject({ usage: { inputTokens: 20, outputTokens: 7, totalTokens: 27, cacheReadTokens: 5, cacheWriteTokens: 3 } });
    const next = continued(input, events);
    const before = JSON.stringify(next);
    await collect(adapter, next);
    expect(JSON.stringify(next)).toBe(before);
    expect(body().thinking).toEqual({ type: "adaptive" });
    expect(body().tool_choice).toEqual({ type: "auto" });
    const messages = body(1).messages as JsonObject[];
    expect(messages[1].content).toEqual([
      { type: "thinking", thinking: "private", signature: "sig+/=" }, { type: "text", text: "Check." }, { type: "tool_use", id: "call_1", name: "lookup", input: { key: "color" } }
    ]);
    expect(messages[2].content).toMatchObject([{ type: "tool_result", tool_use_id: "call_1", is_error: false }]);
  });

  it.each(["qwen", "doubao"] as const)("preserves %s continuation using its explicit thinking policy", async (provider) => {
    const { adapter, body } = setup(provider, [chat(provider === "doubao"), chat(provider === "doubao")]);
    const input = request(provider);
    const events = await collect(adapter, input);
    await collect(adapter, continued(input, events));
    const messages = body(1).messages as JsonObject[];
    expect(messages[2].reasoning_content).toBe("private-summary");
    expect(messages[2].content).toBe("");
    if (provider === "qwen") {
      expect(body()).toMatchObject({ enable_thinking: true, preserve_thinking: true, max_completion_tokens: 1024, tool_choice: "auto" });
      expect(body()).not.toHaveProperty("thinking");
    } else {
      expect(body()).toMatchObject({ thinking: { type: "enabled" }, tool_choice: "auto" });
      expect(messages[2].encrypted_content).toBe("opaque+/=");
      expect(body()).not.toHaveProperty("enable_thinking");
    }
  });

  it.each(["qwen", "doubao"] as const)("accepts nullable tool_calls from %s during text and reasoning deltas", async (provider) => {
    const { adapter } = setup(provider, [sse([
      { choices: [{ delta: { role: "assistant", content: null, reasoning_content: "private summary", tool_calls: null } }] },
      { choices: [{ delta: { content: "Synthetic answer", tool_calls: null }, finish_reason: "stop" }] }, "[DONE]"
    ])]);
    const events = await collect(adapter, request(provider));
    expect(events.find((event) => event.type === "text-delta")).toMatchObject({ text: "Synthetic answer" });
    expect(events.at(-1)).toEqual({ type: "response-end", finishReason: "stop" });
  });

  it("keeps non-null malformed tool_calls as a protocol failure", async () => {
    const { adapter } = setup("qwen", [sse([{ choices: [{ delta: { tool_calls: {} }, finish_reason: "stop" }] }, "[DONE]"])]);
    expect((await collect(adapter, request("qwen"))).map((event) => event.type)).toEqual(["transport-error"]);
  });

  it.each(["openai", "anthropic", "qwen", "doubao"] as const)("measures all serialized %s input bytes and has no stale token anchor", async (provider) => {
    const reply = provider === "openai" ? openai() : provider === "anthropic" ? anthropic() : chat();
    const { adapter, body } = setup(provider, [reply]);
    const input = request(provider);
    const count = await adapter.countTokens(input);
    await collect(adapter, input);
    expect(count).toEqual({ inputTokens: Buffer.byteLength(JSON.stringify(body()), "utf8"), source: "estimate" });
    adapter.invalidateTokenCount?.(input.invocationId);
    expect(await adapter.countTokens(input)).toEqual(count);
  });

  it("narrows a fallback specific tool request to that tool without claiming forced selection", async () => {
    const { adapter, body } = setup("qwen", [chat()]);
    await collect(adapter, { ...request("qwen"), toolChoice: { specific: "finish" } });
    expect(body().tools).toMatchObject([{ function: { name: "finish" } }]);
    expect(body().tools).toHaveLength(1);
    expect(adapter.capabilities(models.qwen).toolChoiceFallback).toEqual({ required: "auto", specific: "auto" });
  });

  it("fails incomplete OpenAI responses atomically while accounting reported usage", async () => {
    const { adapter } = setup("openai", [sse([{ type: "response.incomplete", response: { status: "incomplete", output: openaiItems, usage: { input_tokens: 8, output_tokens: 4 } } }])]);
    const ctx = context(adapter);
    const events = await collect(adapter, request("openai"), ctx);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("transport-error");
    expect(ctx.usage.snapshot()).toEqual({ inputTokens: 8, outputTokens: 4, totalTokens: 12, providerRequests: 1 });
  });

  it("rejects duplicate tool IDs before exposing any assistant blocks", async () => {
    const { adapter } = setup("openai", [openai([...openaiItems, openaiItems[2]])]);
    const events = await collect(adapter, request("openai"));
    expect(events.map((e) => e.type)).toEqual(["transport-error"]);
  });

  it("fails closed when OpenAI omits encrypted stateless reasoning", async () => {
    const { adapter } = setup("openai", [openai([{ type: "reasoning", id: "r1", summary: [] }, openaiItems[2]])]);
    expect((await collect(adapter, request("openai"))).map((e) => e.type)).toEqual(["transport-error"]);
  });

  it("keeps independent parallel tool calls paired by their IDs", async () => {
    const { adapter } = setup("qwen", [sse([
      { choices: [{ delta: { tool_calls: [
        { index: 1, id: "call_b", function: { name: "lookup", arguments: '{"key":"b"}' } },
        { index: 0, id: "call_a", function: { name: "lookup", arguments: '{"key":"a"}' } }
      ] }, finish_reason: "tool_calls" }] }, "[DONE]"
    ])]);
    const events = await collect(adapter, request("qwen"));
    expect(events.filter((e) => e.type === "tool-call-start")).toMatchObject([{ callId: "call_a", providerIndex: 0 }, { callId: "call_b", providerIndex: 1 }]);
    expect(events.filter((e) => e.type === "tool-arguments-delta")).toMatchObject([{ raw: '{"key":"a"}' }, { raw: '{"key":"b"}' }]);
  });

  it("rejects an Anthropic thinking block without its completed signature", async () => {
    const { adapter } = setup("anthropic", [sse([
      { type: "message_start", message: { id: "msg" } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "private" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "answer" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }
    ])]);
    expect((await collect(adapter, request("anthropic"))).map((e) => e.type)).toEqual(["transport-error"]);
  });

  it.each(['["array"]', '"scalar"', 'null', '{"partial":'])("fails closed on Anthropic wire-invalid input %s without fabricating replay data", async (raw) => {
    const { adapter } = setup("anthropic", [sse([
      { type: "message_start", message: { id: "msg" } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: "lookup", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: raw } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" }
    ])]);
    expect((await collect(adapter, request("anthropic"))).map((e) => e.type)).toEqual(["transport-error"]);
  });

  it("handles UTF-8 and CRLF split across byte chunks", async () => {
    const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"虚构🌳"},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]\r\n\r\n');
    const stream = new ReadableStream<Uint8Array>({ start(c) { for (const byte of bytes) c.enqueue(new Uint8Array([byte])); c.close(); } });
    const { adapter } = setup("qwen", [new Response(stream, { headers: { "content-type": "text/event-stream" } })]);
    const events = await collect(adapter, request("qwen"));
    expect(events.find((e) => e.type === "text-delta")).toMatchObject({ text: "虚构🌳" });
    expect(events.at(-1)).toEqual({ type: "response-end", finishReason: "stop" });
  });

  it("rejects missing terminal markers and output-limit truncation without partial tool execution", async () => {
    const bad = { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "lookup", arguments: '{"key":' } }] }, finish_reason: "tool_calls" }] };
    const length = { choices: [{ ...bad.choices[0], finish_reason: "length" }] };
    for (const frames of [[bad], [length, "[DONE]"]]) {
      const { adapter } = setup("qwen", [sse(frames)]);
      expect((await collect(adapter, request("qwen"))).map((e) => e.type)).toEqual(["transport-error"]);
    }
  });

  it.each(["credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "organization_usage_limit_exceeded", "insufficient_quota"])("classifies a bounded HTTP 429 %s response as billing without exposing raw data", async (code) => {
    const { adapter, fetcher } = setup("openai", [new Response(JSON.stringify({ error: { code, message: "private-prompt synthetic-secret" } }), { status: 429 })]);
    const events = await collect(adapter, request("openai"));
    expect(events).toEqual([{ type: "transport-error", error: { code: "billing", message: "模型账户余额不足或需要处理账单。", retryable: false } }]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(JSON.stringify(events)).not.toMatch(/private-prompt|synthetic-secret|exhausted|exceeded/);
  });

  it("keeps unknown and oversized 429 bodies as generic rate limits and bounds consumption", async () => {
    for (const raw of [JSON.stringify({ error: { code: "private-code", message: "private-message" } }), `${" ".repeat(17 * 1024)}{"error":{"code":"credit_balance_exhausted"}}`]) {
      const { adapter } = setup("openai", [new Response(raw, { status: 429 })]);
      const events = await collect(adapter, request("openai"));
      expect(events).toMatchObject([{ type: "transport-error", error: { code: "rate-limit", retryable: false } }]);
      expect(JSON.stringify(events)).not.toMatch(/private-code|private-message/);
    }
  });

  it("classifies a streamed billing failure without leaking the provider message", async () => {
    const { adapter } = setup("openai", [sse([{ type: "response.failed", response: { status: "failed", error: { code: "credit_balance_exhausted", message: "private-body" } } }])]);
    const events = await collect(adapter, request("openai"));
    expect(events).toMatchObject([{ type: "transport-error", error: { code: "billing" } }]);
    expect(JSON.stringify(events)).not.toContain("private-body");
  });

  it.each(["openai", "qwen", "doubao", "anthropic"] as const)("lets Runtime return a same-ID schema error for a complete %s call and continue", async (provider) => {
    const invalidInputs = provider === "anthropic" ? ['{"key":123}'] : ['{"key":', '["not-an-object"]'];
    for (const raw of invalidInputs) {
      const response = (name: string, id: string, argumentsText: string): Response => {
        if (provider === "openai") return openai([{ type: "function_call", call_id: id, name, arguments: argumentsText, status: "completed" }]);
        if (provider === "anthropic") return sse([
          { type: "message_start", message: { id: "msg" } },
          { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } },
          { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: argumentsText } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" }
        ]);
        return sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: argumentsText } }] }, finish_reason: "tool_calls" }] }, "[DONE]"]);
      };
      const { adapter, body, fetcher } = setup(provider, [response("lookup", "call_1", raw), response("finish", "call_2", '{"answer":"repaired"}')]);
      const run = vi.fn(async () => ({ value: "unused" }));
      const tool: ToolDefinition<{ key: string }, { value: string }> = {
        name: "lookup", version: "1", description: "Read synthetic data", input: defineSchema("1", z.object({ key: z.string() }).strict()),
        output: defineSchema("1", z.object({ value: z.string() })), access: [], effect: "none", authority: "observe", approval: "never",
        parallelSafety: "sequential", idempotency: "idempotent", repeatability: "repeatable", run
      };
      const task: TaskProfile<Record<string, never>, { answer: string }> = {
        id: "synthetic-repair", version: "1", input: defineSchema("1", z.object({}).strict()), objective: "Return synthetic result", instructions: [],
        context: { contributors: [], availableSources: [] }, tools: [{ toolName: "lookup", access: [], allowedEffects: ["none"] }],
        primaryTerminal: { name: "finish", description: "Finish", input: defineSchema("1", z.object({ answer: z.string() })) },
        providerRequirements: ["native-tools"], activityMappingKey: "test", turns: { maxToolTurns: 4, maxTerminalAttempts: 3, proseResponse: "finalize" }
      };
      const runtime = new AgentRuntime({ provider: adapter, tools: [tool as ToolDefinition<unknown, unknown>], executionJournal: new MemoryExecutionJournal() });
      await expect(runtime.start(task, {}, { projectId: "synthetic", currentDocumentId: "chapter", currentDocumentRevision: 1 }).result).resolves.toMatchObject({ value: { answer: "repaired" } });
      expect(run).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(2);
      const native = body(1);
      if (provider === "openai") {
        const input = native.input as JsonObject[];
        expect(input.find((item) => item.type === "function_call" && item.call_id === "call_1")?.arguments).toBe(raw);
        expect(input.find((item) => item.type === "function_call_output" && item.call_id === "call_1")?.output).toMatch(/"status":"(?:error|rejected)"/);
      } else if (provider === "anthropic") {
        const messages = native.messages as JsonObject[];
        const blocks = messages.flatMap((item) => item.content as JsonObject[]);
        expect(blocks.find((item) => item.type === "tool_use")?.input).toEqual({ key: 123 });
        expect(blocks.find((item) => item.type === "tool_result")).toMatchObject({ tool_use_id: "call_1", is_error: true });
      } else {
        const messages = native.messages as JsonObject[];
        const assistant = messages.find((item) => item.role === "assistant")!;
        expect((assistant.tool_calls as JsonObject[])[0].function).toMatchObject({ arguments: raw });
        expect(messages.find((item) => item.role === "tool" && item.tool_call_id === "call_1")?.content).toMatch(/"status":"(?:error|rejected)"/);
      }
    }
  });

  it("does not invent zero usage when a successful response omits usage", async () => {
    const { adapter } = setup("qwen", [sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"])]);
    const events = await collect(adapter, request("qwen"));
    expect(events.at(-1)?.type).toBe("response-end");
    expect(events.some((e) => e.type === "usage")).toBe(false);
  });

  it("rejects opaque continuation belonging to another model before making a request", async () => {
    const source = setup("openai", [openai()]);
    const input = request("openai");
    const events = await collect(source.adapter, input);
    const target = setup("anthropic", []);
    const result = await collect(target.adapter, { ...continued(input, events), model: models.anthropic });
    expect(result.map((e) => e.type)).toEqual(["transport-error"]);
    expect(target.fetcher).not.toHaveBeenCalled();
  });

  it.each([401, 403, 402, 429, 500])("redacts HTTP %i bodies and never retries a received response", async (status) => {
    const { adapter, fetcher } = setup("openai", [new Response("synthetic-secret raw-body private-thought", { status })]);
    const events = await collect(adapter, request("openai"));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(events[0].type).toBe("transport-error");
    expect(JSON.stringify(events)).not.toMatch(/synthetic-secret|raw-body|private-thought/);
  });

  it("cancels a pending stream without an assistant envelope", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('data: {"type":"response.created"}\n\n')); }, cancel });
    const { adapter } = setup("openai", [new Response(stream, { headers: { "content-type": "text/event-stream" } })]);
    const controller = new AbortController();
    const promise = collect(adapter, request("openai"), context(adapter, controller));
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await expect(promise).rejects.toThrow("取消");
    expect(cancel).toHaveBeenCalledOnce();
  });
});
