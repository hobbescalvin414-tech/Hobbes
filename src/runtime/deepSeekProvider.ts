import type { JsonObject, JsonValue } from "../shared/json";
import { resolveDeepSeekLimits } from "./modelLimits";
import type {
  CanonicalMessage,
  CanonicalRequest,
  ProviderAdapter,
  ProviderCallContext,
  ProviderCapabilities,
  ProviderEvent,
  ProviderFinishReason,
  ProviderProgress,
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
  responseStartTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  reasoningLog?: ProviderReasoningLog;
  capabilities: ProviderCapabilities;
  pricing?: TokenPricing;
};

export type ProviderReasoningLogEntry = {
  occurredAt: string;
  provider: string;
  model: string;
  invocationId: string;
  requestId: string;
  attempt: number;
  status: "completed" | "failed" | "cancelled";
  finishReason?: ProviderFinishReason;
  errorCode?: string;
  chunks: number;
  reasoningContent: string;
};

export type ProviderReasoningLog = (entry: ProviderReasoningLogEntry) => void | Promise<void>;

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
    completion_tokens_details?: { reasoning_tokens?: number };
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
  private readonly responseStartTimeoutMs: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly tokenAnchors = new Map<string, { serializedRequest: string; inputTokens: number }>();

  constructor(
    protected readonly config: OpenAICompatibleChatConfig,
    private readonly request: Fetch = fetch
  ) {
    this.id = config.provider;
    this.model = config.model;
    this.maxRetries = clampInteger(config.maxRetries ?? 3, 0, 5);
    this.retryBaseMs = clampInteger(config.retryBaseMs ?? 200, 1, 5_000);
    this.responseStartTimeoutMs = clampInteger(config.responseStartTimeoutMs ?? 120_000, 1, 1_800_000);
    this.streamIdleTimeoutMs = clampInteger(config.streamIdleTimeoutMs ?? 300_000, 1, 1_800_000);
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

  async countTokens(request: CanonicalRequest): Promise<{ inputTokens: number; source: "provider-usage-plus-delta" | "estimate" }> {
    const serializedRequest = JSON.stringify(this.toBody(request));
    const anchor = this.tokenAnchors.get(request.invocationId);
    if (!anchor) return { inputTokens: estimateOpenAICompatibleTokens(serializedRequest), source: "estimate" };
    const added = addedRequestParts(anchor.serializedRequest, serializedRequest);
    return {
      inputTokens: Math.min(
        estimateOpenAICompatibleTokens(serializedRequest),
        anchor.inputTokens + Buffer.byteLength(added, "utf8")
      ),
      source: "provider-usage-plus-delta"
    };
  }

  invalidateTokenCount(invocationId: string): void {
    this.tokenAnchors.delete(invocationId);
  }

  private async performAttempt(request: CanonicalRequest, context: ProviderCallContext): Promise<ProviderEvent[]> {
    const timeout = new AbortController();
    const progress = new ProgressReporter(context.onProgress);
    const timer = setTimeout(() => timeout.abort(
      new ProviderFailure("response-start", "Model provider response did not start in time", false)
    ), this.responseStartTimeoutMs);
    const abort = (): void => timeout.abort(context.signal.reason);
    context.signal.addEventListener("abort", abort, { once: true });
    progress.start();
    try {
      const body = JSON.stringify(this.toBody(request));
      let response: Response;
      try {
        response = await this.request(this.endpoint(), {
          method: "POST",
          redirect: "error",
          headers: {
            ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
            "content-type": "application/json",
            accept: "text/event-stream"
          },
          body,
          signal: timeout.signal
        });
      } catch (cause) {
        if (context.signal.aborted) throw context.signal.reason ?? cause;
        if (timeout.signal.aborted) throw timeout.signal.reason
          ?? new ProviderFailure("response-start", "Model provider response did not start in time", false);
        throw new ProviderFailure("provider-network", "Could not reach the model provider", true);
      }
      if (!response.ok) throw this.httpFailure(response);
      clearTimeout(timer);
      if (!response.body) throw new ProviderFailure("provider-contract", "Model provider returned no response stream", false);
      const events = await this.readSse(response.body, context, progress);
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
      if (usage.inputTokens > 0) this.rememberTokenAnchor(request, usage.inputTokens);
      return events;
    } finally {
      clearTimeout(timer);
      progress.stop();
      context.signal.removeEventListener("abort", abort);
    }
  }

  private rememberTokenAnchor(request: CanonicalRequest, inputTokens: number): void {
    this.tokenAnchors.set(request.invocationId, {
      serializedRequest: JSON.stringify(this.toBody(request)),
      inputTokens
    });
    if (this.tokenAnchors.size <= 128) return;
    const oldest = this.tokenAnchors.keys().next().value;
    if (oldest) this.tokenAnchors.delete(oldest);
  }

  private async readSse(
    body: ReadableStream<Uint8Array>,
    context: ProviderCallContext,
    progress: ProgressReporter
  ): Promise<ProviderEvent[]> {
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
        const { done, value } = await readWithControl(reader, context, this.streamIdleTimeoutMs);
        if (done) break;
        progress.chunk();
        buffer += decoder.decode(value, { stream: true });
        const frames = splitFrames(buffer);
        buffer = frames.remainder;
        for (const frame of frames.complete) {
          progress.frame();
          const data = frameData(frame);
          if (data === undefined) continue;
          if (sawDone) throw new ProviderFailure("provider-contract", "Model provider emitted data after stream completion", false);
          if (data === "[DONE]") { sawDone = true; continue; }
          let value: unknown;
          try { value = JSON.parse(data); }
          catch { throw new ProviderFailure("provider-contract", "Model provider returned malformed SSE JSON", false); }
          const chunk = parseChunk(value);
          if (finishReason && chunk.choices?.some((choice) =>
            (choice.finish_reason !== undefined && choice.finish_reason !== null)
            || (choice.delta && Object.keys(choice.delta).length > 0)
          )) {
            throw new ProviderFailure("provider-contract", "Model provider emitted content after the finish reason", false);
          }
          progress.content(chunk);
          const text=chunk.choices?.[0]?.delta?.content;
          if(text)context.onText?.(text);
          responseId ??= chunk.id;
          const reason = normalizeFinishReason(chunk.choices?.[0]?.finish_reason);
          if (reason) finishReason = reason;
          chunks.push(chunk);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const data = frameData(buffer);
        if (data === "[DONE]" && !sawDone) sawDone = true;
        else if (data !== undefined) throw new ProviderFailure("provider-contract", "Model provider stream ended with a partial SSE frame", false);
      }
    } catch (cause) {
      this.accountFailedUsage(chunks, context);
      if (context.signal.aborted) {
        await this.recordReasoning(context, chunks, "cancelled", undefined, "cancelled");
        throw context.signal.reason ?? cause;
      }
      if (cause instanceof ProviderFailure) {
        await this.recordReasoning(context, chunks, "failed", undefined, cause.code);
        throw cause;
      }
      await this.recordReasoning(context, chunks, "failed", undefined, "provider-network");
      throw new ProviderFailure("provider-network", "Model provider stream was interrupted", false);
    } finally {
      reader.releaseLock();
    }
    if (!sawDone || !finishReason) {
      this.accountFailedUsage(chunks, context);
      await this.recordReasoning(context, chunks, "failed", finishReason, "provider-contract");
      throw new ProviderFailure("provider-contract", "Model provider stream ended before a complete response", false);
    }
    if (finishReason === "length" && chunks.some((chunk) => (chunk.choices?.[0]?.delta?.tool_calls?.length ?? 0) > 0)) {
      this.accountFailedUsage(chunks, context);
      await this.recordReasoning(context, chunks, "failed", finishReason, "provider-contract");
      throw new ProviderFailure("provider-contract", "Model provider truncated a tool call at its output limit", false);
    }
    try {
      const events = assembleChunks(chunks, responseId, finishReason);
      await this.recordReasoning(context, chunks, "completed", finishReason);
      progress.complete();
      return events;
    } catch (cause) {
      this.accountFailedUsage(chunks, context);
      await this.recordReasoning(context, chunks, "failed", finishReason, "provider-contract");
      throw cause;
    }
  }

  private toBody(request: CanonicalRequest): JsonObject {
    const capabilities = this.capabilities(request.model);
    if (!capabilities.nativeTools) throw new ProviderFailure("capability", "Provider does not support native tools", false);
    const requestedToolChoice = typeof request.toolChoice === "object" ? "specific" : request.toolChoice;
    const providerToolChoice = capabilities.toolChoice.has(requestedToolChoice)
      ? requestedToolChoice
      : requestedToolChoice === "required" || requestedToolChoice === "specific"
        ? capabilities.toolChoiceFallback?.[requestedToolChoice]
        : undefined;
    if (!providerToolChoice || !capabilities.toolChoice.has(providerToolChoice)) {
      throw new ProviderFailure("capability", `Provider does not support tool choice: ${requestedToolChoice}`, false);
    }
    const availableTools = [...request.tools, request.primaryTerminal];
    const specificToolName = typeof request.toolChoice === "object" ? request.toolChoice.specific : undefined;
    const selectedTools = requestedToolChoice === "specific" && providerToolChoice === "auto" && specificToolName
      ? availableTools.filter((tool) => tool.name === specificToolName)
      : availableTools;
    if (selectedTools.length === 0) {
      throw new ProviderFailure("capability", "The requested specific tool is not available", false);
    }
    const tools = selectedTools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        ...(capabilities.strictJsonSchema === "enforced" ? { strict: true } : {})
      }
    }));
    const choice = providerToolChoice === "specific" && typeof request.toolChoice === "object"
      ? { type: "function", function: { name: request.toolChoice.specific } }
      : providerToolChoice;
    return {
      model: request.model,
      messages: request.messages.map((message) => this.toMessage(message, capabilities)) as unknown as JsonValue,
      tools: tools as unknown as JsonValue,
      tool_choice: choice as unknown as JsonValue,
      max_tokens: request.maxOutputTokens,
      stream: true,
      stream_options: { include_usage: true }
    };
  }

  protected toMessage(message: CanonicalMessage, capabilities: ProviderCapabilities): JsonObject {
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
    const canonicalRole = message.role === "context-summary" ? "user" : message.role;
    const role = canonicalRole === "system" && capabilities.systemRole === "developer"
      ? "developer"
      : canonicalRole;
    return { role, content: message.content.map((block) => block.text).join("\n") };
  }

  private endpoint(): string {
    return `${this.config.baseURL.replace(/\/+$/, "")}/chat/completions`;
  }

  private httpFailure(response: Response): ProviderFailure {
    if (response.status === 402) {
      return new ProviderFailure("billing", "Model provider payment required (402): check account balance and billing", false);
    }
    if (response.status === 401 || response.status === 403) {
      return new ProviderFailure("authentication", "Model provider rejected the configured API key", false);
    }
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    if (response.status === 429) return new ProviderFailure("rate-limit", "Model provider rate limit exceeded", false, retryAfterMs);
    if (response.status === 408 || response.status === 409 || response.status >= 500) {
      return new ProviderFailure("provider", `Model provider temporarily failed (${response.status})`, false, retryAfterMs);
    }
    return new ProviderFailure("provider", `Model provider rejected the request (${response.status})`, false);
  }

  private async waitBeforeRetry(retry: number, retryAfterMs: number | undefined, context: ProviderCallContext): Promise<void> {
    const delay = retryAfterMs ?? Math.min(5_000, this.retryBaseMs * 2 ** retry);
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => { clearTimeout(timer); reject(context.signal.reason ?? new Error("Invocation cancelled")); };
      const timer = setTimeout(() => { context.signal.removeEventListener("abort", abort); resolve(); }, delay);
      context.signal.addEventListener("abort", abort, { once: true });
      if (context.signal.aborted) abort();
    });
  }

  private assertActive(context: ProviderCallContext): void {
    if (context.signal.aborted) throw context.signal.reason ?? new Error("Invocation cancelled");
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
    if (!usage) return;
    context.usage.addUsage(usage);
    this.addCost(usage, context);
  }

  private async recordReasoning(
    context: ProviderCallContext,
    chunks: readonly ProviderChunk[],
    status: ProviderReasoningLogEntry["status"],
    finishReason?: ProviderFinishReason,
    errorCode?: string
  ): Promise<void> {
    if (!this.config.reasoningLog) return;
    const reasoningContent = chunks
      .flatMap((chunk) => chunk.choices ?? [])
      .map((choice) => choice.delta?.reasoning_content)
      .filter((value): value is string => typeof value === "string")
      .join("");
    try {
      await this.config.reasoningLog({
        occurredAt: new Date().toISOString(),
        provider: this.id,
        model: this.model,
        invocationId: context.invocationId,
        requestId: context.requestId,
        attempt: context.attempt,
        status,
        ...(finishReason ? { finishReason } : {}),
        ...(errorCode ? { errorCode } : {}),
        chunks: chunks.length,
        reasoningContent
      });
    } catch {
      // Development diagnostics must never alter Provider behavior.
    }
  }
}

export function estimateOpenAICompatibleTokens(serializedRequest: string): number {
  return Math.max(1, Buffer.byteLength(serializedRequest, "utf8"));
}

function addedRequestParts(previous: string, current: string): string {
  const before = JSON.parse(previous) as JsonObject;
  const after = JSON.parse(current) as JsonObject;
  const oldMessages = new Map<string, number>();
  for (const message of Array.isArray(before.messages) ? before.messages : []) {
    const serialized = JSON.stringify(message);
    oldMessages.set(serialized, (oldMessages.get(serialized) ?? 0) + 1);
  }
  let added = "";
  for (const message of Array.isArray(after.messages) ? after.messages : []) {
    const serialized = JSON.stringify(message);
    const remaining = oldMessages.get(serialized) ?? 0;
    if (remaining > 0) oldMessages.set(serialized, remaining - 1);
    else added += `${serialized},`;
  }
  for (const [key, value] of Object.entries(after)) {
    if (key !== "messages" && JSON.stringify(value) !== JSON.stringify(before[key])) {
      added += `${JSON.stringify(key)}:${JSON.stringify(value)},`;
    }
  }
  return added;
}

export class DeepSeekChatAdapter extends OpenAICompatibleChatAdapter {
  constructor(config: DeepSeekChatConfig, request: Fetch = fetch) {
    super({
      ...config,
      provider: config.provider ?? "deepseek",
      capabilities: deepSeekCapabilities(
        config.contextWindow,
        config.maxOutputTokens,
        config.pricing !== undefined,
        config.model,
        config.contextWindow === undefined ? "provider-profile" : "configured"
      )
    }, request);
  }

  protected override toMessage(message: CanonicalMessage, capabilities: ProviderCapabilities): JsonObject {
    const result = super.toMessage(message, capabilities);
    if (message.role !== "assistant") return result;
    const reasoningContent = message.content
      .filter((block) => block.type === "reasoning")
      .map((block) => typeof block.value === "string" ? block.value : JSON.stringify(block.value))
      .join("");
    return reasoningContent.length > 0
      ? { ...result, reasoning_content: reasoningContent }
      : result;
  }
}

export function deepSeekCapabilities(
  contextWindow: number | undefined = undefined,
  maxOutputTokens: number | undefined = undefined,
  hasPricing = false,
  model = "deepseek-chat",
  contextWindowSource: ProviderCapabilities["contextWindowSource"] = "provider-profile"
): ProviderCapabilities {
  const limits = resolveDeepSeekLimits(model, contextWindow, maxOutputTokens);
  const v4ThinkingTools = ["deepseek-v4-pro", "deepseek-flash", "deepseek-v4-flash"].includes(model);
  return {
    nativeTools: true,
    toolChoice: v4ThinkingTools
      ? new Set(["auto", "none"])
      : new Set(["auto", "required", "specific"]),
    ...(v4ThinkingTools
      ? { toolChoiceFallback: { required: "auto", specific: "auto" } as const }
      : {}),
    strictJsonSchema: "best-effort",
    parallelToolCalls: true,
    mixedTextAndToolBlocks: true,
    streamingToolArguments: true,
    nativeToolError: false,
    systemRole: "system",
    reasoningBlocks: true,
    promptCaching: true,
    responseResume: false,
    ...limits,
    contextWindowSource,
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
      if (!Number.isInteger(call.index)) throw new ProviderFailure("provider-contract", "Model provider omitted a tool-call index", false);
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
            throw new ProviderFailure("provider-contract", "Model provider changed a tool-call ID", false);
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
    if (chunk.usage) usage = readUsage(chunk.usage) ?? usage;
  }
  endScalarBlock();
  for (const { index } of toolBlocks.values()) events.push({ type: "block-end", index });
  if (usage) events.push({ type: "usage", usage });
  events.push({ type: "response-end", finishReason });
  return events;
}

function parseChunk(value: unknown): ProviderChunk {
  if (!isRecord(value)) throw new ProviderFailure("provider-contract", "Model provider returned an invalid SSE payload", false);
  return value as ProviderChunk;
}

function normalizeFinishReason(value: unknown): ProviderFinishReason | undefined {
  if (value === null || value === undefined) return undefined;
  if (value === "stop" || value === "tool_calls" || value === "length") return value;
  if (value === "cancelled") return "cancelled";
  if (value === "content_filter" || value === "insufficient_system_resource") return "error";
  return "unknown";
}

function readUsage(value: NonNullable<ProviderChunk["usage"]>): ProviderUsageDelta | undefined {
  if (value.prompt_tokens == null && value.completion_tokens == null && value.total_tokens == null) return undefined;
  const inputTokens = finite(value.prompt_tokens);
  const outputTokens = finite(value.completion_tokens);
  const suppliedTotal = finite(value.total_tokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: suppliedTotal > 0 ? suppliedTotal : inputTokens + outputTokens,
    ...(value.prompt_cache_hit_tokens != null ? { cacheReadTokens: finite(value.prompt_cache_hit_tokens) } : {}),
    ...(value.completion_tokens_details?.reasoning_tokens != null
      ? { reasoningTokens: finite(value.completion_tokens_details.reasoning_tokens) } : {})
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
  return new ProviderFailure("provider-network", "Could not reach the model provider", true);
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
  context: ProviderCallContext,
  idleTimeoutMs: number
): Promise<ReadableStreamReadResult<Uint8Array>> {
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
      finish(() => reject(new ProviderFailure("stream-idle", "Model provider stream became idle", false)));
    }, idleTimeoutMs);
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) { abort(); return; }
    reader.read().then(
      (value) => finish(() => resolve(value)),
      (cause) => finish(() => reject(cause))
    );
  });
}

class ProgressReporter {
  private readonly startedAt = Date.now();
  private lastReportedAt = this.startedAt;
  private phase: "waiting" | "reasoning" | "responding" = "waiting";
  private chunks = 0;
  private frames = 0;

  constructor(private readonly report?: (progress: ProviderProgress) => void) {}

  start(): void {
    this.emit();
  }

  chunk(): void {
    this.chunks += 1;
    if (Date.now() - this.lastReportedAt >= 1_000) this.emit();
  }

  frame(): void {
    this.frames += 1;
  }

  content(chunk: ProviderChunk): void {
    const delta = chunk.choices?.[0]?.delta;
    const next = (typeof delta?.content === "string" && delta.content.length > 0) || (delta?.tool_calls?.length ?? 0) > 0
      ? "responding"
      : typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0
        ? "reasoning"
        : undefined;
    if (next && next !== this.phase && !(this.phase === "responding" && next === "reasoning")) {
      this.phase = next;
      this.emit();
    }
  }

  complete(): void {
    this.safeReport({
      phase: "completed",
      elapsedMs: Date.now() - this.startedAt,
      chunks: this.chunks,
      frames: this.frames
    });
  }

  stop(): void {
    // Progress is edge-triggered by actual transport activity; there is no timer to retain.
  }

  private emit(): void {
    const now = Date.now();
    this.lastReportedAt = now;
    const elapsedMs = now - this.startedAt;
    this.safeReport(this.phase === "waiting"
      ? { phase: "waiting", elapsedMs }
      : { phase: this.phase, elapsedMs, chunks: this.chunks, frames: this.frames });
  }

  private safeReport(progress: ProviderProgress): void {
    try { this.report?.(progress); }
    catch { /* Provider progress is best-effort. */ }
  }
}
