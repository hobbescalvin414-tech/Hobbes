import { AgentError, abortError } from "./AgentError";
import type { ModelGateway, ModelMessage, ModelRequest, ModelStep } from "./ModelGateway";
import type { ToolCall } from "./ToolRegistry";
import { isJsonValue } from "../shared/json";

export type OpenAICompatibleConfig = {
  provider: string;
  baseURL: string;
  model: string;
  apiKey: string;
  maxRetries?: number;
};

type Fetch = typeof fetch;

class EmptyModelContentError extends Error {}

export class OpenAICompatibleModel implements ModelGateway {
  private readonly maxRetries: number;
  readonly identity: { provider: string; model: string };

  constructor(
    private readonly config: OpenAICompatibleConfig,
    private readonly request: Fetch = fetch
  ) {
    this.maxRetries = Math.max(0, Math.min(config.maxRetries ?? 2, 2));
    this.identity = { provider: config.provider, model: config.model };
  }

  async next(request: ModelRequest): Promise<ModelStep> {
    let body = {
      model: this.config.model,
      messages: this.toProviderMessages(request),
      tools: request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema
        }
      })),
      tool_choice: "auto",
      response_format: { type: "json_object" },
      max_tokens: request.maxOutputTokens,
      stream: false
    };
    let transientRetries = 0;
    let providerRequests = 0;
    let recoveredEmptyContent = false;
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    for (;;) {
      if (request.signal.aborted) throw this.withUsage(abortError(request.signal), providerRequests, usage);
      if (Date.now() >= request.deadline) throw this.withUsage(new AgentError("deadline", "Task deadline exceeded"), providerRequests, usage);
      try {
        providerRequests += 1;
        const response = await this.request(this.endpoint(), {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            "content-type": "application/json"
          },
          body: JSON.stringify(body),
          signal: request.signal
        });
        if (!response.ok) {
          const error = this.httpError(response.status);
          if (error.retryable && transientRetries < this.maxRetries) {
            await this.waitBeforeRetry(transientRetries, response.headers.get("retry-after"), request);
            transientRetries += 1;
            continue;
          }
          throw error;
        }
        let payload: unknown;
        try {
          payload = await response.json();
        } catch (cause) {
          throw new AgentError("provider", "Model provider returned invalid JSON", false, { cause });
        }
        const responseUsage = this.readUsage(payload);
        usage.inputTokens += responseUsage.inputTokens;
        usage.outputTokens += responseUsage.outputTokens;
        usage.totalTokens += responseUsage.totalTokens;
        try {
          return this.parseResponse(payload, { ...usage, providerRequests });
        } catch (cause) {
          if (cause instanceof EmptyModelContentError && !recoveredEmptyContent) {
            recoveredEmptyContent = true;
            body = {
              ...body,
              messages: [
                ...body.messages,
                {
                  role: "user",
                  content: "The previous response was empty. Return the required JSON object now; do not add commentary."
                }
              ]
            };
            continue;
          }
          throw cause;
        }
      } catch (cause) {
        if (request.signal.aborted) throw this.withUsage(abortError(request.signal), providerRequests, usage);
        if (cause instanceof AgentError) throw this.withUsage(cause, providerRequests, usage);
        if (cause instanceof EmptyModelContentError) {
          throw this.withUsage(
            new AgentError("provider", "Model provider returned empty content after one recovery attempt"),
            providerRequests,
            usage
          );
        }
        if (transientRetries < this.maxRetries) {
          await this.waitBeforeRetry(transientRetries, null, request);
          transientRetries += 1;
          continue;
        }
        throw this.withUsage(new AgentError("network", "Could not reach the model provider", true, { cause }), providerRequests, usage);
      }
    }
  }

  private endpoint(): string {
    return `${this.config.baseURL.replace(/\/+$/, "")}/chat/completions`;
  }

  private toProviderMessages(request: ModelRequest): unknown[] {
    const messages = request.messages.map((message) => this.toProviderMessage(message));
    messages.splice(1, 0, {
      role: "system",
      content: [
        "When you finish, return only one JSON object matching this JSON Schema.",
        JSON.stringify(request.outputSchema),
        "Do not put the JSON in a Markdown code fence."
      ].join("\n")
    });
    return messages;
  }

  private toProviderMessage(message: ModelMessage): unknown {
    if (message.role === "tool") {
      return {
        role: "tool",
        tool_call_id: message.callId,
        content: JSON.stringify(message.content)
      };
    }
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content,
        tool_calls: message.toolCalls.length > 0
          ? message.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.input) }
            }))
          : undefined
      };
    }
    return message;
  }

  private parseResponse(value: unknown, usage: ModelStep["usage"]): ModelStep {
    if (!isRecord(value)) throw new AgentError("provider", "Model provider returned an invalid response");
    const choice = Array.isArray(value.choices) ? value.choices[0] : undefined;
    if (!isRecord(choice) || !isRecord(choice.message)) {
      throw new AgentError("provider", "Model provider returned no assistant message");
    }
    const rawCalls = choice.message.tool_calls;
    const calls = Array.isArray(rawCalls) ? rawCalls.map((call) => this.parseToolCall(call)) : [];
    const content = typeof choice.message.content === "string" ? choice.message.content : null;
    const base = {
      message: { role: "assistant" as const, content, toolCalls: calls },
      usage,
      provenance: {
        provider: this.config.provider,
        model: typeof value.model === "string" ? value.model : this.config.model,
        responseId: typeof value.id === "string" ? value.id : undefined
      },
      finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : calls.length > 0 ? "tool_calls" : "stop"
    };
    if (calls.length > 0) return { ...base, type: "tools", calls };
    if (!content?.trim()) throw new EmptyModelContentError("Model provider returned empty content");
    let output: unknown;
    try {
      output = JSON.parse(content);
    } catch (cause) {
      throw new AgentError("validation", "Model provider returned invalid JSON", false, { cause });
    }
    if (!isJsonValue(output)) throw new AgentError("validation", "Model provider returned unsupported JSON");
    return { ...base, type: "done", output };
  }

  private readUsage(value: unknown): Omit<ModelStep["usage"], "providerRequests"> {
    const raw = isRecord(value) && isRecord(value.usage) ? value.usage : {};
    return {
      inputTokens: numberOrZero(raw.prompt_tokens),
      outputTokens: numberOrZero(raw.completion_tokens),
      totalTokens: numberOrZero(raw.total_tokens)
    };
  }

  private parseToolCall(value: unknown): ToolCall {
    if (!isRecord(value) || typeof value.id !== "string" || !isRecord(value.function) || typeof value.function.name !== "string") {
      throw new AgentError("provider", "Model provider returned an invalid tool call");
    }
    let input: unknown;
    try {
      input = JSON.parse(typeof value.function.arguments === "string" ? value.function.arguments : "{}");
    } catch (cause) {
      throw new AgentError("validation", "Model provider returned invalid tool arguments", false, { cause });
    }
    if (!isJsonValue(input)) throw new AgentError("validation", "Model provider returned unsupported tool arguments");
    return { id: value.id, name: value.function.name, input };
  }

  private httpError(status: number): AgentError {
    if (status === 401 || status === 403) {
      return new AgentError("authentication", "Model provider rejected the configured API key");
    }
    if (status === 429) return new AgentError("rate-limit", "Model provider rate limit exceeded", true);
    if (status === 408 || status === 409 || status >= 500) {
      return new AgentError("provider", `Model provider temporarily failed (${status})`, true);
    }
    return new AgentError("provider", `Model provider rejected the request (${status})`);
  }

  private async waitBeforeRetry(attempt: number, retryAfter: string | null, request: ModelRequest): Promise<void> {
    const headerMs = this.retryAfterMs(retryAfter);
    const delay = headerMs ?? Math.min(5_000, 200 * 2 ** attempt);
    if (delay >= request.deadline - Date.now()) throw new AgentError("deadline", "Task deadline exceeded");
    await new Promise<void>((resolve, reject) => {
      const cancel = (): void => {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", cancel);
        reject(abortError(request.signal));
      };
      const finish = (): void => {
        request.signal.removeEventListener("abort", cancel);
        resolve();
      };
      const timer = setTimeout(finish, delay);
      request.signal.addEventListener("abort", cancel, { once: true });
      if (request.signal.aborted) cancel();
    });
  }

  private retryAfterMs(value: string | null): number | null {
    if (!value) return null;
    if (/^\d+(\.\d+)?$/.test(value.trim())) return Math.max(0, Number(value) * 1_000);
    const date = Date.parse(value);
    return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
  }

  private withUsage(
    error: AgentError,
    providerRequests: number,
    usage: { inputTokens: number; outputTokens: number; totalTokens: number }
  ): AgentError {
    return error.withProviderUsage(providerRequests, usage.inputTokens, usage.outputTokens, usage.totalTokens);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
