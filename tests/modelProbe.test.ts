import { describe, expect, it, vi } from "vitest";
import { createModelProvider, providerOptions } from "../src/runtime/providers";
import { probeModel } from "../src/main/modelProbe";
import type { ProviderAdapter, ProviderEvent } from "../src/runtime/types";
import type { ModelProvider } from "../src/shared/modelSettings";

type Body = Record<string, unknown>;
function sse(frames: unknown[]): Response {
  return new Response(frames.map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
function output(provider: ModelProvider, name?: string, value?: string): Response {
  const args = name === "read_test_value" ? {} : { value };
  const id = `call-${name}`;
  if (provider === "openai") return sse([{ type: "response.completed", response: { id: "synthetic-response", status: "completed", usage: { input_tokens: 10, output_tokens: 5 }, output: name
    ? [{ type: "function_call", status: "completed", call_id: id, name, arguments: JSON.stringify(args) }]
    : [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "连接正常" }] }] } }]);
  if (provider === "anthropic") return sse([
    { type: "message_start", message: { id: "synthetic-response", usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: name ? { type: "tool_use", id, name, input: args } : { type: "text", text: "连接正常" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: name ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" }
  ]);
  return sse([
    { id: "synthetic-response", choices: [{ index: 0, delta: name
      ? { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }
      : { content: "连接正常" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: name ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    "[DONE]"
  ]);
}
function resultValues(body: Body, provider: ModelProvider): string[] {
  const messages = (provider === "openai" ? body.input : body.messages) as Body[];
  const results: string[] = [];
  const add = (content: unknown): void => {
    if (typeof content !== "string") return;
    const parsed = JSON.parse(content) as { content?: Array<{ value?: { value?: string } }> };
    const value = parsed.content?.[0]?.value?.value;
    if (value) results.push(value);
  };
  for (const message of messages) {
    if (provider === "openai" && message.type === "function_call_output") add(message.output);
    else if (provider === "anthropic" && Array.isArray(message.content)) {
      for (const block of message.content as Body[]) if (block.type === "tool_result") add(block.content);
    } else if (message.role === "tool") add(message.content);
  }
  return results;
}

describe("isolated model onboarding", () => {
  function preflight(events: ProviderEvent[]): { adapter: ProviderAdapter; stream: ReturnType<typeof vi.fn> } {
    const base = createModelProvider({ provider: "openai", model: "gpt-5.6-terra", baseURL: "https://api.openai.com/v1", apiKey: "synthetic" });
    const stream = vi.fn(async function* () { yield* events; });
    return { adapter: { id: base.id, model: base.model, capabilities: (model) => base.capabilities(model), countTokens: async () => ({ inputTokens: 10 }), stream }, stream };
  }
  const textEvents: ProviderEvent[] = [
    { type: "response-start" }, { type: "block-start", index: 0, block: "text" },
    { type: "text-delta", index: 0, text: "连接正常" }, { type: "block-end", index: 0 }
  ];
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])("rejects invalid preflight token accounting (%s) before running tools", async (inputTokens) => {
    const { adapter, stream } = preflight([...textEvents,
      { type: "usage", usage: { inputTokens, outputTokens: 5, totalTokens: 15 } }, { type: "response-end", finishReason: "stop" }]);
    const result = await probeModel(adapter, new AbortController().signal);
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("用量") });
    expect(stream).toHaveBeenCalledOnce();
  });
  it.each([undefined, { inputTokens: 10, outputTokens: 0, totalTokens: 10 }])("rejects missing or zero-output preflight usage", async (usage) => {
    const { adapter, stream } = preflight([...textEvents,
      ...(usage ? [{ type: "usage" as const, usage }] : []), { type: "response-end", finishReason: "stop" }]);
    expect(await probeModel(adapter, new AbortController().signal)).toMatchObject({ ok: false, message: expect.stringContaining("用量") });
    expect(stream).toHaveBeenCalledOnce();
  });

  it("rejects a mixed text-and-tool preflight even when usage and stop are present", async () => {
    const { adapter, stream } = preflight([...textEvents,
      { type: "tool-call-start", index: 1, providerIndex: 1, callId: "unexpected", toolName: "finish_connection_test" },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }, { type: "response-end", finishReason: "stop" }]);
    const result = await probeModel(adapter, new AbortController().signal);
    expect(result.ok).toBe(false);
    expect(stream).toHaveBeenCalledOnce();
  });
  it("normalizes setup failures that happen before entering the provider stream", async () => {
    const { adapter, stream } = preflight([]);
    adapter.capabilities = () => { throw new Error("private-key private-path"); };
    const result = await probeModel(adapter, new AbortController().signal);
    expect(result).toMatchObject({ ok: false, checks: [] });
    expect(JSON.stringify(result)).not.toContain("private-");
    expect(stream).not.toHaveBeenCalled();
  });

  it.each(providerOptions.map((option) => option.id))("runs %s through real adapter, synthetic tools and terminal without a project", async (provider) => {
    const option = providerOptions.find((item) => item.id === provider)!;
    const bodies: Body[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Body;
      bodies.push(body);
      expect(Number(body.max_tokens ?? body.max_output_tokens ?? body.max_completion_tokens)).toBeLessThanOrEqual(8192);
      expect(String(init?.body)).not.toContain("not-for-model");
      if (bodies.length === 1) return output(provider);
      const values = resultValues(body, provider);
      if (!values.length) return output(provider, "read_test_value");
      if (values.length === 1) return output(provider, "check_test_value", values[0]);
      return output(provider, "finish_model_test", values.at(-1));
    };
    const adapter = createModelProvider({ provider, model: option.models[0].id, baseURL: option.baseURL, apiKey: "not-for-model" }, fetcher);
    const result = await probeModel(adapter, new AbortController().signal);
    expect(result.ok).toBe(true);
    expect(result.checks).toContain("独立终结动作");
    expect(bodies).toHaveLength(4);
    const terminalTools = bodies.at(-1)!.tools as Body[];
    expect(terminalTools.map((tool) => tool.name ?? (tool.function as Body)?.name)).toEqual(["finish_model_test"]);
    if (provider === "openai") expect(bodies.at(-1)!.tool_choice).toEqual({ type: "function", name: "finish_model_test" });
    expect(JSON.stringify(result)).not.toContain("not-for-model");
  });

  it.each([2, 3, 4])("rejects absent usage in tool-chain response %s even when preflight reported usage", async (missingUsageCall) => {
    let requests = 0;
    const base = createModelProvider({ provider: "openai", model: "gpt-5.6-terra", baseURL: "https://api.openai.com/v1", apiKey: "synthetic" }, async (_url, init) => {
      requests += 1;
      const body = JSON.parse(String(init?.body)) as Body;
      if (requests === 1) return output("openai");
      const values = resultValues(body, "openai");
      return !values.length ? output("openai", "read_test_value")
        : values.length === 1 ? output("openai", "check_test_value", values[0])
          : output("openai", "finish_model_test", values.at(-1));
    });
    const adapter: ProviderAdapter = {
      id: base.id, model: base.model, capabilities: (model) => base.capabilities(model),
      countTokens: (request) => base.countTokens(request),
      async *stream(request, context) {
        for await (const event of base.stream(request, context)) {
          if (requests === missingUsageCall && event.type === "usage") continue;
          yield event;
        }
      }
    };
    const result = await probeModel(adapter, new AbortController().signal);
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("用量") });
    expect(requests).toBe(missingUsageCall);
  });

  it("cancels during tool continuation and never publishes a successful probe", async () => {
    const controller = new AbortController();
    let requests = 0;
    const adapter = createModelProvider({ provider: "openai", model: "gpt-5.6-terra", baseURL: "https://api.openai.com/v1", apiKey: "synthetic" }, async (_url, init) => {
      requests += 1;
      if (requests === 1) return output("openai");
      if (requests === 2) return output("openai", "read_test_value");
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("private-error")), { once: true });
        queueMicrotask(() => controller.abort());
      });
    });
    expect(await probeModel(adapter, controller.signal)).toMatchObject({ ok: false, message: "检测已取消。" });
    expect(requests).toBe(3);
  });

  it("cancels a stalled response without creating any project or finishing successfully", async () => {
    const controller = new AbortController();
    const adapter = createModelProvider({ provider: "openai", model: "gpt-5.6-terra", baseURL: "https://api.openai.com/v1", apiKey: "synthetic" }, async (_url, init) => {
      return new Promise((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("private-error")), { once: true }); queueMicrotask(() => controller.abort()); });
    });
    const result = await probeModel(adapter, controller.signal);
    expect(result.ok).toBe(false);
    expect(result.message).toBe("检测已取消。");
  });
});
