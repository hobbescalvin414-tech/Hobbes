import type { JsonObject, JsonValue } from "../../shared/json";
import type { CanonicalRequest, ProviderEvent, ProviderUsageDelta } from "../types";
import { type CompletedResponse, type ResponseReader, SseModelAdapter, outputText, outputTool, text, usage } from "./base";
import { fail, ModelFailure, object, providerError } from "./transport";

export class OpenAIResponsesAdapter extends SseModelAdapter {
  readonly api = "responses";
  protected path(): string { return "responses"; }
  protected reader(): ResponseReader { return new ResponsesReader(); }
  protected body(request: CanonicalRequest): JsonObject {
    this.check(request);
    const input: JsonValue[] = [];
    for (const message of request.messages) {
      if (message.role === "assistant") {
        const replay = this.replay(message);
        if (replay) { input.push(...replay); continue; }
        for (const block of message.content) {
          if (block.type === "text") input.push({ role: "assistant", content: [{ type: "output_text", text: block.text }] });
          if (block.type === "tool_call") {
            if (!block.callId || !block.toolName || block.completeness !== "complete") fail();
            input.push({ type: "function_call", call_id: block.callId, name: block.toolName, arguments: typeof block.rawInput === "string" ? block.rawInput : JSON.stringify(block.rawInput) });
          }
        }
      } else if (message.role === "tool") {
        input.push({ type: "function_call_output", call_id: message.callId, output: JSON.stringify({ status: message.status, content: message.content }) });
      } else {
        input.push({ role: message.role === "context-summary" ? "user" : message.role, content: text(message) });
      }
    }
    return {
      model: this.model, input, store: false, stream: true,
      include: ["reasoning.encrypted_content"], reasoning: { effort: "medium" },
      max_output_tokens: request.maxOutputTokens, parallel_tool_calls: true,
      tools: this.tools(request).map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false })),
      tool_choice: typeof request.toolChoice === "object" ? { type: "function", name: request.toolChoice.specific } : request.toolChoice
    };
  }
}

class ResponsesReader implements ResponseReader {
  usage?: ProviderUsageDelta;
  private response?: JsonObject;
  push(frame: JsonObject | "[DONE]"): void {
    if (frame === "[DONE]") return;
    if (this.response) fail();
    if (frame.type === "error") throw providerError(frame);
    if (frame.type === "response.completed" || frame.type === "response.incomplete" || frame.type === "response.failed") {
      const response = object(frame.response);
      if (response.usage) {
        const raw = object(response.usage);
        const cached = raw.input_tokens_details ? object(raw.input_tokens_details).cached_tokens : undefined;
        const reasoning = raw.output_tokens_details ? object(raw.output_tokens_details).reasoning_tokens : undefined;
        this.usage = usage(raw.input_tokens, raw.output_tokens, { cacheRead: cached, reasoning });
      }
      if (frame.type === "response.failed") throw providerError(response.error);
      if (frame.type !== "response.completed" || response.status !== "completed") {
        throw new ModelFailure(frame.type === "response.incomplete" ? "provider-length" : "provider", "模型未完成本次响应，请检查输出预算或重试。");
      }
      this.response = response;
    }
  }
  finish(): CompletedResponse {
    if (!this.response || !Array.isArray(this.response.output)) fail();
    const events: ProviderEvent[] = [];
    const ids = new Set<string>();
    let index = 0;
    for (const value of this.response.output) {
      const item = object(value);
      if (item.type === "function_call") {
        if (item.status !== undefined && item.status !== "completed") fail();
        if (typeof item.arguments !== "string") fail();
        outputTool(events, index++, item.call_id, item.name, item.arguments, ids);
      } else if (item.type === "message") {
        if (item.role !== "assistant" || (item.status !== undefined && item.status !== "completed")) fail();
        if (!Array.isArray(item.content)) fail();
        for (const part of item.content) {
          const block = object(part);
          if (block.type === "output_text") outputText(events, index++, block.text);
          else if (block.type === "refusal") throw new ModelFailure("provider-refusal", "模型无法处理本次请求。");
          else fail();
        }
      } else if (item.type === "reasoning") {
        if (typeof item.encrypted_content !== "string" || !item.encrypted_content) fail("模型没有返回无服务器存储模式所需的完整推理状态。");
      } else {
        // Hosted tools are not enabled; accepting them would bypass the local tool boundary.
        fail("模型返回了未配置的响应类型。");
      }
    }
    if (!events.length) fail("模型没有返回可用的文字或工具调用。");
    return { ...(typeof this.response.id === "string" ? { id: this.response.id } : {}), items: this.response.output, events, tools: ids.size > 0 };
  }
}
