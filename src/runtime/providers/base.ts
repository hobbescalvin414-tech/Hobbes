import type { JsonObject, JsonValue } from "../../shared/json";
import type { ModelProvider } from "../../shared/modelSettings";
import type { CanonicalMessage, CanonicalRequest, ProviderAdapter, ProviderCallContext, ProviderCapabilities, ProviderEvent, ProviderUsageDelta } from "../types";
import { active, fail, ModelFailure, object, readSse, safeFailure } from "./transport";
import { resolveModelProfile } from "./profiles";

export type ModelConnection = { provider: ModelProvider; baseURL: string; model: string; apiKey: string };
export type CompletedResponse = { id?: string; items: JsonValue[]; events: ProviderEvent[]; tools: boolean };
export interface ResponseReader {
  usage?: ProviderUsageDelta;
  push(frame: JsonObject | "[DONE]"): void;
  finish(): CompletedResponse;
}

export abstract class SseModelAdapter implements ProviderAdapter {
  readonly id: ModelProvider;
  readonly model: string;
  abstract readonly api: string;
  constructor(protected readonly config: ModelConnection, private readonly fetcher: typeof fetch = fetch) {
    this.id = config.provider;
    this.model = config.model;
    if (!resolveModelProfile(this.id, this.model)) throw new ModelFailure("capability", "该模型尚无已维护的能力配置。");
  }
  capabilities(model: string): ProviderCapabilities {
    const profile = resolveModelProfile(this.id, model);
    if (!profile || model !== this.model) throw new ModelFailure("capability", "模型与当前连接不匹配。");
    const forced = this.id === "openai";
    return {
      nativeTools: true,
      toolChoice: new Set(forced ? ["auto", "required", "specific", "none"] : ["auto", "none"]),
      ...(!forced ? { toolChoiceFallback: { required: "auto", specific: "auto" } as const } : {}),
      strictJsonSchema: "best-effort", parallelToolCalls: true,
      mixedTextAndToolBlocks: true, streamingToolArguments: true,
      nativeToolError: this.id === "anthropic", systemRole: this.id === "anthropic" ? "separate" : "system",
      reasoningBlocks: true, promptCaching: true, responseResume: false,
      // Conservatively reserve output inside a separately published input ceiling.
      contextWindow: Math.min(profile.contextWindow, profile.maxInputTokens ?? profile.contextWindow), maxOutputTokens: profile.defaultOutputTokens,
      contextWindowSource: "provider-profile",
      usage: { input: true, output: true, cacheRead: true, cacheWrite: this.id === "anthropic", cost: false }
    };
  }
  protected abstract body(request: CanonicalRequest): JsonObject;
  protected abstract reader(): ResponseReader;
  protected abstract path(): string;
  async countTokens(request: CanonicalRequest): Promise<{ inputTokens: number; source: "estimate" }> {
    try {
      return { inputTokens: Math.max(1, Buffer.byteLength(JSON.stringify(this.body(request)), "utf8")), source: "estimate" };
    } catch (cause) { throw safeFailure(cause); }
  }
  invalidateTokenCount(): void { /* No usage cache: every estimate measures the full request. */ }
  async *stream(request: CanonicalRequest, context: ProviderCallContext): AsyncIterable<ProviderEvent> {
    const parser = this.reader();
    let usageHandedOff = false;
    try {
      active(context.signal);
      const body = this.body(request);
      context.usage.addRequest();
      const headers: Record<string, string> = this.id === "anthropic"
        ? { ...(this.config.apiKey ? { "x-api-key": this.config.apiKey } : {}), "anthropic-version": "2023-06-01" }
        : this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {};
      if (this.id === "openai") {
        // Responses gateways can require a stable thread identity even with full replay.
        // Compaction is a separate transcript and must not share its conversation lane.
        headers["thread-id"] = request.primaryTerminal.name === "return_context_summary"
          ? `${request.invocationId}:summary:${request.requestId}` : request.invocationId;
      }
      await readSse(`${this.config.baseURL.replace(/\/+$/, "")}/${this.path()}`, headers, body, context, this.fetcher, frame => {
        parser.push(frame);
        if(!context.onText||frame==="[DONE]")return;
        if(frame.type==="response.output_text.delta"&&typeof frame.delta==="string")context.onText(frame.delta);
        else if(frame.type==="content_block_delta"&&frame.delta){
          const delta=object(frame.delta);
          if(delta.type==="text_delta"&&typeof delta.text==="string")context.onText(delta.text);
        }else if(Array.isArray(frame.choices)&&frame.choices.length){
          const delta=object(object(frame.choices[0]).delta??{});
          if(typeof delta.content==="string")context.onText(delta.content);
        }
      });
      const response = parser.finish();
      const events: ProviderEvent[] = [
        { type: "response-start", ...(response.id ? { providerResponseId: response.id } : {}) },
        ...response.events,
        // Exactly one opaque copy of the complete ordered provider output. Rendered blocks are not used for replay.
        { type: "opaque-block", index: 1_000_000, value: { provider: this.id, model: this.model, api: this.api, items: response.items } },
        ...(parser.usage ? [{ type: "usage", usage: parser.usage } as const] : []),
        { type: "response-end", finishReason: response.tools ? "tool_calls" : "stop" }
      ];
      for (const event of events) {
        active(context.signal);
        yield event;
        if (event.type === "usage") usageHandedOff = true;
      }
    } catch (cause) {
      if (context.signal.aborted) throw new ModelFailure("cancelled", "模型请求已取消。");
      const failure = safeFailure(cause);
      yield { type: "transport-error", error: { code: failure.code, message: failure.message, retryable: false } };
    } finally {
      if (!usageHandedOff && parser.usage) context.usage.addUsage(parser.usage);
    }
  }
  protected check(request: CanonicalRequest): void {
    this.capabilities(request.model);
    const profile = resolveModelProfile(this.id, this.model)!;
    if (!Number.isInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0 || request.maxOutputTokens > profile.maxOutputTokens) {
      throw new ModelFailure("capability", "请求的输出预算超出当前模型配置。");
    }
  }
  protected replay(message: Extract<CanonicalMessage, { role: "assistant" }>): JsonValue[] | undefined {
    const opaque = message.content.filter((block) => block.type === "opaque");
    if (opaque.length > 1) fail();
    if (!opaque.length) {
      if (message.content.some((block) => block.type === "reasoning")) fail("缺少模型的完整续接状态。");
      return undefined;
    }
    const envelope = object(opaque[0].value);
    if (envelope.provider !== this.id || envelope.model !== this.model || envelope.api !== this.api || !Array.isArray(envelope.items)) {
      fail("模型续接状态与当前连接不匹配。");
    }
    return envelope.items;
  }
  protected tools(request: CanonicalRequest): CanonicalRequest["tools"] {
    const all = [...request.tools, request.primaryTerminal];
    const unique = all.filter((tool, index) => all.findIndex((item) => item.name === tool.name) === index);
    if (typeof request.toolChoice === "object") {
      const name = request.toolChoice.specific;
      const selected = unique.filter((tool) => tool.name === name);
      if (!selected.length) fail("所请求的工具不可用。");
      if (!this.capabilities(request.model).toolChoice.has("specific")) return selected;
    }
    return unique;
  }
}

export function text(message: CanonicalMessage): string {
  return message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}

export function outputText(events: ProviderEvent[], index: number, value: unknown): void {
  if (typeof value !== "string") fail();
  if (!value) return;
  events.push({ type: "block-start", index, block: "text" }, { type: "text-delta", index, text: value }, { type: "block-end", index });
}

export function outputTool(events: ProviderEvent[], index: number, id: unknown, name: unknown, input: unknown, ids: Set<string>, providerIndex = index): void {
  if (typeof id !== "string" || !id || typeof name !== "string" || !name || ids.has(id)) fail();
  ids.add(id);
  // An arguments string is a complete wire value even when its JSON/schema is invalid.
  // Runtime returns a same-call-ID tool error and lets the model repair it. Native
  // Messages input, by contrast, must already be an object at the wire boundary.
  const raw = typeof input === "string" ? input : JSON.stringify(object(input));
  events.push(
    { type: "block-start", index, block: "tool-call" },
    { type: "tool-call-start", index, providerIndex, callId: id, toolName: name },
    { type: "tool-arguments-delta", index, raw },
    { type: "block-end", index }
  );
}

export function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function usage(input: unknown, output: unknown, details: {
  cacheRead?: unknown; cacheWrite?: unknown; reasoning?: unknown;
}): ProviderUsageDelta | undefined {
  const i = tokens(input), o = tokens(output);
  if (i === undefined || o === undefined) return undefined;
  const read = tokens(details.cacheRead), write = tokens(details.cacheWrite), thought = tokens(details.reasoning);
  return { inputTokens: i, outputTokens: o, totalTokens: i + o,
    ...(read !== undefined ? { cacheReadTokens: read } : {}), ...(write !== undefined ? { cacheWriteTokens: write } : {}),
    ...(thought !== undefined ? { reasoningTokens: thought } : {}) };
}
