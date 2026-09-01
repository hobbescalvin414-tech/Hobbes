import type { JsonObject, JsonValue } from "../shared/json";
import type {
  CanonicalMessage,
  CanonicalRequest,
  ProviderAdapter,
  ProviderCallContext,
  ProviderCapabilities,
  ProviderEvent,
  ProviderFinishReason,
  ProviderUsageDelta
} from "./types";

type Fetch = typeof fetch;

export type TokenPricing = {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cacheReadPerMillionUsd?: number;
  cacheWritePerMillionUsd?: number;
};

export type OpenAICompatibleChatConfig = {
  provider: string;
  baseURL: string;
  model: string;
  apiKey: string;
  maxRetries?: number;
  retryBaseMs?: number;
  capabilities: ProviderCapabilities;
  pricing?: TokenPricing;
};

export type DeepSeekChatConfig = Omit<OpenAICompatibleChatConfig, "provider" | "capabilities"> & {
  provider?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  pricing?: TokenPricing;
};

type ProviderChunk = {
  id?: string;
  choices?: Array<{
    index?: number;
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
  };
};

class ProviderFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number
  ) {
    super(message);
  }
}

export class OpenAICompatibleChatAdapter implements ProviderAdapter {
  readonly id: string;
  readonly model: string;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;

  constructor(
    protected readonly config: OpenAICompatibleChatConfig,
    private readonly request: Fetch = fetch
  ) {
    this.id = config.provider;
    this.model = config.model;
    this.maxRetries = clampInteger(config.maxRetries ?? 2, 0, 5);
    this.retryBaseMs = clampInteger(config.retryBaseMs ?? 200, 1, 5_000);
  }

  capabilities(model: string): ProviderCapabilities {
    if (model !== this.model) throw new Error(`Provider model is not configured: ${model}`);
    return this.config.capabilities;
  }

  async *stream(request: CanonicalRequest, context: ProviderCallContext): AsyncIterable<ProviderEvent> {
    for (let retry = 0; ; retry += 1) {
      this.assertActive(context);
      context.attempt = retry + 1;
      context.usage.addRequest();
      try {
        const events = await this.performAttempt(request, context);
        const completedUsage = events.find(
          (event): event is Extract<ProviderEvent, { type: "usage" }> => event.type === "usage"
        )?.usage;
        let usageHandedOff = false;
        try {
          for (const event of events) {
            this.assertActive(context);
            yield event;
            if (event.type === "usage") usageHandedOff = true;
          }
        } finally {
          if (!usageHandedOff && completedUsage) context.usage.addUsage(completedUsage);
        }
        return;
      } catch (cause) {
        if (context.signal.aborted) throw context.signal.reason ?? new Error("Invocation cancelled");
        const failure = normalizeFailure(cause);
        if (!failure.retryable || retry >= this.maxRetries) {
          yield { type: "transport-error", error: { code: failure.code, message: failure.message, retryable: failure.retryable } };
          return;
        }
        try {
          await this.waitBeforeRetry(retry, failure.retryAfterMs, context);
        } catch (waitCause) {
          if (context.signal.aborted) throw context.signal.reason ?? waitCause;
          const waitFailure = normalizeFailure(waitCause);
          yield { type: "transport-error", error: { code: waitFailure.code, message: waitFailure.message, retryable: waitFailure.retryable } };
          return;
        }
      }
    }
  }

  async countTokens(request: CanonicalRequest): Promise<{ inputTokens: number }> {
    return { inputTokens: Math.ceil(JSON.stringify(this.toBody(request).messages).length / 4) };
  }

  private async performAttempt(request: CanonicalRequest, context: ProviderCallContext): Promise<ProviderEvent[]> {
    const timeout = new AbortController();
    const remaining = context.deadline - Date.now();
    if (remaining <= 0) throw new ProviderFailure("deadline", "Provider deadline exceeded", false);
    const timer = setTimeout(() => timeout.abort(new ProviderFailure("deadline", "Provider deadline exceeded", false)), remaining);
    const abort = (): void => timeout.abort(context.signal.reason);
    context.signal.addEventListener("abort", abort, { once: true });
    try {
      const body = JSON.stringify(this.toBody(request));
      let response: Response;
      try {
        response = await this.request(this.endpoint(), {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            "content-type": "application/json",
            accept: "text/event-stream"
          },
          body,
          signal: timeout.signal
        });
      } catch (cause) {
        if (context.signal.aborted) throw context.signal.reason ?? cause;
        if (timeout.signal.aborted) throw timeout.signal.reason ?? new ProviderFailure("deadline", "Provider deadline exceeded", false);
        throw new ProviderFailure("network", "Could not reach the model provider", true);
      }
      if (!response.ok) throw this.httpFailure(response);
      if (!response.body) throw new ProviderFailure("provider-contract", "Model provider returned no response stream", true);
      const events = await this.readSse(response.body, context);
      const usage = events.filter((event): event is Extract<ProviderEvent, { type: "usage" }> => event.type === "usage")
        .reduce<ProviderUsageDelta>((sum, event) => ({
          inputTokens: sum.inputTokens + event.usage.inputTokens,
          outputTokens: sum.outputTokens + event.usage.outputTokens,
          totalTokens: sum.totalTokens + event.usage.totalTokens,
          cacheReadTokens: (sum.cacheReadTokens ?? 0) + (event.usage.cacheReadTokens ?? 0),
          cacheWriteTokens: (sum.cacheWriteTokens ?? 0) + (event.usage.cacheWriteTokens ?? 0)
        }), { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
      if (usage.totalTokens > 0 || usage.inputTokens > 0 || usage.outputTokens > 0) {
        this.addCost(usage, context);
      }
      return events;
    } finally {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", abort);
    }
  }

  private async readSse(body: ReadableStream<Uint8Array>, context: ProviderCallContext): Promise<ProviderEvent[]> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sawDone = false;
    let finishReason: ProviderFinishReason | undefined;
    let responseId: string | undefined;
    const chunks: ProviderChunk[] = [];
    try {
      for (;;) {
        this.assertActive(context);
        const { done, value } = await readWithControl(reader, context);
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = splitFrames(buffer);
        buffer = frames.remainder;
        for (const frame of frames.complete) {
          const data = frameData(frame);
          if (data === undefined) continue;
          if (data === "[DONE]") { sawDone = true; continue; }
          let value: unknown;
          try { value = JSON.parse(data); }
          catch { throw new ProviderFailure("provider-contract", "Model provider returned malformed SSE JSON", true); }
          const chunk = parseChunk(value);
          responseId ??= chunk.id;
          const reason = normalizeFinishReason(chunk.choices?.[0]?.finish_reason);
          if (reason) finishReason = reason;
          chunks.push(chunk);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const data = frameData(buffer);
        if (data === "[DONE]") sawDone = true;
        else if (data !== undefined) throw new ProviderFailure("provider-contract", "Model provider stream ended with a partial SSE frame", true);
      }
    } catch (cause) {
      this.accountFailedUsage(chunks, context);
      if (context.signal.aborted) throw context.signal.reason ?? cause;
      if (cause instanceof ProviderFailure) throw cause;
      throw new ProviderFailure("network", "Model provider stream was interrupted", true);
    } finally {
      reader.releaseLock();
    }
    if (!sawDone || !finishReason) {
      this.accountFailedUsage(chunks, context);
      throw new ProviderFailure("provider-contract", "Model provider stream ended before a complete response", true);
    }
    if (finishReason === "length") {
      this.accountFailedUsage(chunks, context);
      throw new ProviderFailure("provider-contract", "Model provider response was truncated by its output limit", true);
    }
    try {
      return assembleChunks(chunks, responseId, finishReason);
    } catch (cause) {
      this.accountFailedUsage(chunks, context);
      throw cause;
    }
  }

  private toBody(request: CanonicalRequest): JsonObject {
    const capabilities = this.capabilities(request.model);
    if (!capabilities.nativeTools) throw new ProviderFailure("capability", "Provider does not support native tools", false);
    const toolChoice = typeof request.toolChoice === "object" ? "specific" : request.toolChoice;
    if (!capabilities.toolChoice.has(toolChoice)) {
      throw new ProviderFailure("capability", `Provider does not support tool choice: ${toolChoice}`, false);
    }
    const tools = [...request.tools, request.primaryTerminal].map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        ...(capabilities.strictJsonSchema === "enforced" ? { strict: true } : {})
      }
    }));
    const choice = typeof request.toolChoice === "object"
      ? { type: "function", function: { name: request.toolChoice.specific } }
      : request.toolChoice;
    return {
      model: request.model,
      messages: request.messages.map((message) => this.toMessage(message, capabilities)) as unknown as JsonValue,
      tools: tools as unknown as JsonValue,
      tool_choice: choice as unknown as JsonValue,
      ...(usesDeepSeekV4ToolMode(this.config.provider, request.model, toolChoice)
        ? { thinking: { type: "disabled" } }
        : {}),
      max_tokens: request.maxOutputTokens,
      stream: true,
      stream_options: { include_usage: true }
    };
  }

  private toMessage(message: CanonicalMessage, capabilities: ProviderCapabilities): JsonObject {
    if (message.role === "tool") {
      return {
        role: "tool",
        tool_call_id: message.callId,
        content: JSON.stringify({ status: message.status, content: message.content })
      };
    }
    if (message.role === "assistant") {
      const text = message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
      const calls = message.content.filter((block) => block.type === "tool_call").map((block) => ({
        id: block.callId,
        type: "function",
        function: { name: block.toolName, arguments: typeof block.rawInput === "string" ? block.rawInput : JSON.stringify(block.rawInput) }
      }));
      return {
        role: "assistant",
        content: text || null,
        ...(calls.length > 0 ? { tool_calls: calls as unknown as JsonValue } : {})
      };
    }
    const canonicalRole = message.role === "context-summary" ? "system" : message.role;
    const role = canonicalRole === "system" && capabilities.systemRole === "developer"
      ? "developer"
      : canonicalRole;
    return { role, content: message.content.map((block) => block.text).join("\n") };
  }

  private endpoint(): string {
    return `${this.config.baseURL.replace(/\/+$/, "")}/chat/completions`;
  }

  private httpFailure(response: Response): ProviderFailure {
    if (response.status === 401 || response.status === 403) {
      return new ProviderFailure("authentication", "Model provider rejected the configured API key", false);
    }
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    if (response.status === 429) return new ProviderFailure("rate-limit", "Model provider rate limit exceeded", true, retryAfterMs);
    if (response.status === 408 || response.status === 409 || response.status >= 500) {
      return new ProviderFailure("provider", `Model provider temporarily failed (${response.status})`, true, retryAfterMs);
    }
    return new ProviderFailure("provider", `Model provider rejected the request (${response.status})`, false);
  }

  private async waitBeforeRetry(retry: number, retryAfterMs: number | undefined, context: ProviderCallContext): Promise<void> {
    const delay = retryAfterMs ?? Math.min(5_000, this.retryBaseMs * 2 ** retry);
    if (Date.now() + delay >= context.deadline) throw new ProviderFailure("deadline", "Provider deadline exceeded", false);
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => { clearTimeout(timer); reject(context.signal.reason ?? new Error("Invocation cancelled")); };
      const timer = setTimeout(() => { context.signal.removeEventListener("abort", abort); resolve(); }, delay);
      context.signal.addEventListener("abort", abort, { once: true });
      if (context.signal.aborted) abort();
    });
  }

  private assertActive(context: ProviderCallContext): void {
    if (context.signal.aborted) throw context.signal.reason ?? new Error("Invocation cancelled");
    if (Date.now() >= context.deadline) throw new ProviderFailure("deadline", "Provider deadline exceeded", false);
  }

  private addCost(usage: ProviderUsageDelta, context: ProviderCallContext): void {
    const pricing = this.config.pricing;
    if (!pricing) return;
    const input = Math.max(0, usage.inputTokens - (usage.cacheReadTokens ?? 0));
    const usd = input / 1_000_000 * pricing.inputPerMillionUsd
      + usage.outputTokens / 1_000_000 * pricing.outputPerMillionUsd
      + (usage.cacheReadTokens ?? 0) / 1_000_000 * (pricing.cacheReadPerMillionUsd ?? pricing.inputPerMillionUsd)
      + (usage.cacheWriteTokens ?? 0) / 1_000_000 * (pricing.cacheWritePerMillionUsd ?? pricing.inputPerMillionUsd);
    context.cost.addUsd(usd);
  }

  private accountFailedUsage(chunks: readonly ProviderChunk[], context: ProviderCallContext): void {
    const raw = [...chunks].reverse().find((chunk) => chunk.usage)?.usage;
    if (!raw) return;
    const usage = readUsage(raw);
    context.usage.addUsage(usage);
    this.addCost(usage, context);
  }
}

function usesDeepSeekV4ToolMode(provider: string, model: string, toolChoice: string): boolean {
  return provider.toLocaleLowerCase() === "deepseek"
    && model === "deepseek-v4-pro"
    && (toolChoice === "required" || toolChoice === "specific");
}

export class DeepSeekChatAdapter extends OpenAICompatibleChatAdapter {
  constructor(config: DeepSeekChatConfig, request: Fetch = fetch) {
    super({
      ...config,
      provider: config.provider ?? "deepseek",
      capabilities: deepSeekCapabilities(config.contextWindow, config.maxOutputTokens, config.pricing !== undefined)
    }, request);
  }
}

export function deepSeekCapabilities(contextWindow = 64_000, maxOutputTokens = 8_192, hasPricing = false): ProviderCapabilities {
  return {
    nativeTools: true,
    toolChoice: new Set(["auto", "required", "specific"]),
    strictJsonSchema: "best-effort",
    parallelToolCalls: true,
    mixedTextAndToolBlocks: true,
    streamingToolArguments: true,
    nativeToolError: false,
    systemRole: "system",
    reasoningBlocks: true,
    promptCaching: true,
    responseResume: false,
    contextWindow,
    maxOutputTokens,
    usage: { input: true, output: true, cacheRead: true, cacheWrite: false, cost: hasPricing }
  };
}

function assembleChunks(chunks: readonly ProviderChunk[], responseId: string | undefined, finishReason: ProviderFinishReason): ProviderEvent[] {
  const events: ProviderEvent[] = [{ type: "response-start", providerResponseId: responseId }];
  const toolBlocks = new Map<number, { index: number; start: Extract<ProviderEvent, { type: "tool-call-start" }> }>();
  let nextIndex = 0;
  let textIndex: number | undefined;
  let reasoningIndex: number | undefined;
  let usage: ProviderUsageDelta | undefined;
  const endScalarBlock = (): void => {
    const index = textIndex ?? reasoningIndex;
    if (index !== undefined) events.push({ type: "block-end", index });
    textIndex = undefined;
    reasoningIndex = undefined;
  };
  for (const chunk of chunks) {
    const delta = chunk.choices?.[0]?.delta;
    if (typeof delta?.content === "string" && delta.content.length > 0) {
      if (textIndex === undefined) {
        endScalarBlock();
        textIndex = nextIndex++;
        events.push({ type: "block-start", index: textIndex, block: "text" });
      }
      events.push({ type: "text-delta", index: textIndex, text: delta.content });
    }
    if (typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0) {
      if (reasoningIndex === undefined) {
        endScalarBlock();
        reasoningIndex = nextIndex++;
        events.push({ type: "block-start", index: reasoningIndex, block: "reasoning" });
      }
      events.push({ type: "reasoning-delta", index: reasoningIndex, value: delta.reasoning_content });
    }
    const calls = delta?.tool_calls ?? [];
    if (calls.length > 0) {
      endScalarBlock();
    }
    for (const call of calls) {
      if (!Number.isInteger(call.index)) throw new ProviderFailure("provider-contract", "Model provider omitted a tool-call index", true);
      const providerIndex = call.index!;
      let toolBlock = toolBlocks.get(providerIndex);
      if (toolBlock === undefined) {
        const index = nextIndex++;
        const start: Extract<ProviderEvent, { type: "tool-call-start" }> = {
          type: "tool-call-start", index, providerIndex, callId: call.id, toolName: call.function?.name
        };
        toolBlock = { index, start };
        toolBlocks.set(providerIndex, toolBlock);
        events.push({ type: "block-start", index, block: "tool-call" });
        events.push(start);
      } else {
        if (call.id !== undefined) {
          if (toolBlock.start.callId !== undefined && toolBlock.start.callId !== call.id) {
            throw new ProviderFailure("provider-contract", "Model provider changed a tool-call ID", true);
          }
          toolBlock.start.callId = call.id;
        }
        if (call.function?.name !== undefined) {
          toolBlock.start.toolName = toolBlock.start.toolName === undefined
            ? call.function.name
            : toolBlock.start.toolName === call.function.name
              ? toolBlock.start.toolName
              : toolBlock.start.toolName + call.function.name;
        }
      }
      if (call.function?.arguments) events.push({ type: "tool-arguments-delta", index: toolBlock.index, raw: call.function.arguments });
    }
    if (chunk.usage) usage = readUsage(chunk.usage);
  }
  endScalarBlock();
  for (const { index } of toolBlocks.values()) events.push({ type: "block-end", index });
  if (usage) events.push({ type: "usage", usage });
  events.push({ type: "response-end", finishReason });
  return events;
}

function parseChunk(value: unknown): ProviderChunk {
  if (!isRecord(value)) throw new ProviderFailure("provider-contract", "Model provider returned an invalid SSE payload", true);
  return value as ProviderChunk;
}

function normalizeFinishReason(value: unknown): ProviderFinishReason | undefined {
  if (value === null || value === undefined) return undefined;
  if (value === "stop" || value === "tool_calls" || value === "length") return value;
  if (value === "cancelled") return "cancelled";
  if (value === "content_filter" || value === "insufficient_system_resource") return "error";
  return "unknown";
}

function readUsage(value: NonNullable<ProviderChunk["usage"]>): ProviderUsageDelta {
  const inputTokens = finite(value.prompt_tokens);
  const outputTokens = finite(value.completion_tokens);
  const suppliedTotal = finite(value.total_tokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: suppliedTotal > 0 ? suppliedTotal : inputTokens + outputTokens,
    cacheReadTokens: finite(value.prompt_cache_hit_tokens),
    cacheWriteTokens: 0
  };
}

function splitFrames(input: string): { complete: string[]; remainder: string } {
  const normalized = input.replace(/\r\n/g, "\n");
  const parts = normalized.split("\n\n");
  return { complete: parts.slice(0, -1), remainder: parts.at(-1) ?? "" };
}

function frameData(frame: string): string | undefined {
  const lines = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"));
  if (lines.length === 0) return undefined;
  return lines.map((line) => line.slice(5).trimStart()).join("\n");
}

function normalizeFailure(cause: unknown): ProviderFailure {
  if (cause instanceof ProviderFailure) return cause;
  return new ProviderFailure("network", "Could not reach the model provider", true);
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value.trim())) return Math.max(0, Number(value) * 1_000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function readWithControl(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  context: ProviderCallContext
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const remaining = context.deadline - Date.now();
  if (remaining <= 0) throw new ProviderFailure("deadline", "Provider deadline exceeded", false);
  return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      context.signal.removeEventListener("abort", abort);
      action();
    };
    const abort = (): void => {
      void reader.cancel(context.signal.reason).catch(() => undefined);
      finish(() => reject(context.signal.reason ?? new Error("Invocation cancelled")));
    };
    const timer = setTimeout(() => {
      void reader.cancel().catch(() => undefined);
      finish(() => reject(new ProviderFailure("deadline", "Provider deadline exceeded", false)));
    }, remaining);
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) { abort(); return; }
    reader.read().then(
      (value) => finish(() => resolve(value)),
      (cause) => finish(() => reject(cause))
    );
  });
}
