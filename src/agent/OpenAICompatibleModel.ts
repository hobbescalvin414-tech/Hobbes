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

export class OpenAICompatibleModel implements ModelGateway {
  private readonly maxRetries: number;

  constructor(
    private readonly config: OpenAICompatibleConfig,
    private readonly request: Fetch = fetch
  ) {
    this.maxRetries = Math.max(0, Math.min(config.maxRetries ?? 2, 2));
  }

  async next(request: ModelRequest): Promise<ModelStep> {
    const body = {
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

    for (let attempt = 0; ; attempt += 1) {
      if (request.signal.aborted) throw abortError(request.signal);
      if (Date.now() >= request.deadline) throw new AgentError("deadline", "Task deadline exceeded");
      try {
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
          if (error.retryable && attempt < this.maxRetries) {
            await this.waitBeforeRetry(attempt, response.headers.get("retry-after"), request);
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
        return this.parseResponse(payload);
      } catch (cause) {
        if (request.signal.aborted) throw abortError(request.signal);
        if (cause instanceof AgentError) throw cause;
        if (attempt < this.maxRetries) {
          await this.waitBeforeRetry(attempt, null, request);
          continue;
        }
        throw new AgentError("network", "Could not reach the model provider", true, { cause });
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

  private parseResponse(value: unknown): ModelStep {
    if (!isRecord(value)) throw new AgentError("provider", "Model provider returned an invalid response");
    const choice = Array.isArray(value.choices) ? value.choices[0] : undefined;
    if (!isRecord(choice) || !isRecord(choice.message)) {
      throw new AgentError("provider", "Model provider returned no assistant message");
    }
    const rawCalls = choice.message.tool_calls;
    const calls = Array.isArray(rawCalls) ? rawCalls.map((call) => this.parseToolCall(call)) : [];
    const content = typeof choice.message.content === "string" ? choice.message.content : null;
    const usage = isRecord(value.usage) ? value.usage : {};
    const base = {
      message: { role: "assistant" as const, content, toolCalls: calls },
      usage: {
        inputTokens: numberOrZero(usage.prompt_tokens),
        outputTokens: numberOrZero(usage.completion_tokens),
        totalTokens: numberOrZero(usage.total_tokens)
      },
      provenance: {
        provider: this.config.provider,
        model: typeof value.model === "string" ? value.model : this.config.model,
        responseId: typeof value.id === "string" ? value.id : undefined
      },
      finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : calls.length > 0 ? "tool_calls" : "stop"
    };
    if (calls.length > 0) return { ...base, type: "tools", calls };
    if (!content) throw new AgentError("provider", "Model provider returned empty content");
    let output: unknown;
    try {
      output = JSON.parse(content);
    } catch (cause) {
      throw new AgentError("validation", "Model provider returned invalid JSON", false, { cause });
    }
    if (!isJsonValue(output)) throw new AgentError("validation", "Model provider returned unsupported JSON");
    return { ...base, type: "done", output };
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
    const headerMs = retryAfter && /^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1_000 : 0;
    const delay = Math.min(1_000, Math.max(headerMs, 200 * 2 ** attempt));
    if (Date.now() + delay >= request.deadline) throw new AgentError("deadline", "Task deadline exceeded");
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
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
