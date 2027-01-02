import type { JsonObject, JsonValue } from "../../shared/json";
import type { CanonicalRequest, ProviderEvent, ProviderUsageDelta } from "../types";
import { type CompletedResponse, type ResponseReader, SseModelAdapter, outputText, outputTool, text, tokens, usage } from "./base";
import { fail, ModelFailure, object, providerError } from "./transport";

/** Qwen and Doubao share wire parsing, but each has an explicit thinking and continuation policy. */
export class RegionalChatAdapter extends SseModelAdapter {
  readonly api = "chat-completions";
  protected path(): string { return "chat/completions"; }
  protected reader(): ResponseReader { return new ChatReader(); }
  protected body(request: CanonicalRequest): JsonObject {
    this.check(request);
    const messages: JsonValue[] = [];
    for (const message of request.messages) {
      if (message.role === "assistant") {
        const replay = this.replay(message);
        if (replay) { messages.push(...replay); continue; }
        const calls: JsonValue[] = [];
        for (const block of message.content) {
          if (block.type !== "tool_call") continue;
          if (!block.callId || !block.toolName || block.completeness !== "complete") fail();
          calls.push({ id: block.callId, type: "function", function: { name: block.toolName, arguments: typeof block.rawInput === "string" ? block.rawInput : JSON.stringify(block.rawInput) } });
        }
        messages.push({ role: "assistant", content: text(message), ...(calls.length ? { tool_calls: calls } : {}) });
      } else if (message.role === "tool") messages.push({ role: "tool", tool_call_id: message.callId, content: JSON.stringify({ status: message.status, content: message.content }) });
      else messages.push({ role: message.role === "context-summary" ? "user" : message.role, content: text(message) });
    }
    const forced = this.capabilities(this.model).toolChoice.has("required");
    const choice = !forced ? "auto" : typeof request.toolChoice === "object" ? { type: "function", function: { name: request.toolChoice.specific } } : request.toolChoice;
    const policy: JsonObject = this.id === "qwen"
      ? ["submit_character_events","present_character","check_passages"].includes(request.primaryTerminal.name)
        ? { enable_thinking:false, max_completion_tokens:request.maxOutputTokens }
        : { enable_thinking: true, preserve_thinking: true, max_completion_tokens: request.maxOutputTokens }
      : { thinking: { type: "enabled" }, max_tokens: request.maxOutputTokens };
    return {
      model: this.model, messages, stream: true, stream_options: { include_usage: true },
      tools: this.tools(request).map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })),
      tool_choice: choice, ...policy
    };
  }
}

type Call = { id: string; name: string; arguments: string };
class ChatReader implements ResponseReader {
  usage?: ProviderUsageDelta;
  private id?: string;
  private done = false;
  private reason?: string;
  private content = "";
  private reasoning = "";
  private encrypted = "";
  private calls = new Map<number, Call>();
  push(frame: JsonObject | "[DONE]"): void {
    if (this.done) fail();
    if (frame === "[DONE]") { this.done = true; return; }
    if (frame.error) throw providerError(frame);
    if (typeof frame.id === "string") {
      if (this.id !== undefined && this.id !== frame.id) fail();
      this.id = frame.id;
    }
    if (frame.usage) {
      const raw = object(frame.usage);
      const cached = raw.prompt_tokens_details ? object(raw.prompt_tokens_details).cached_tokens : undefined;
      const reasoning = raw.completion_tokens_details ? object(raw.completion_tokens_details).reasoning_tokens : undefined;
      this.usage = usage(raw.prompt_tokens, raw.completion_tokens, { cacheRead: cached, reasoning });
    }
    if (!Array.isArray(frame.choices) || frame.choices.length > 1) fail();
    if (!frame.choices.length) return;
    const choice = object(frame.choices[0]);
    if (choice.index !== undefined && choice.index !== 0) fail();
    const delta = object(choice.delta ?? {});
    if (this.reason && Object.keys(delta).length) fail();
    if (delta.refusal) throw new ModelFailure("provider-refusal", "模型无法处理本次请求。");
    if (delta.role !== undefined && delta.role !== "assistant") fail();
    if (delta.content !== undefined && delta.content !== null) {
      if (typeof delta.content !== "string") fail();
      this.content += delta.content;
    }
    if (delta.reasoning_content !== undefined && delta.reasoning_content !== null) {
      if (typeof delta.reasoning_content !== "string") fail();
      this.reasoning += delta.reasoning_content;
    }
    // Ark's ChoiceDelta.encrypted_content is a string delta. Preserve it independently
    // from the readable summary; returning only the summary loses the original reasoning.
    if (delta.encrypted_content !== undefined && delta.encrypted_content !== null) {
      if (typeof delta.encrypted_content !== "string") fail();
      this.encrypted += delta.encrypted_content;
    }
    if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
      if (!Array.isArray(delta.tool_calls)) fail();
      for (const value of delta.tool_calls) {
        const tool = object(value);
        const index = tokens(tool.index);
        if (index === undefined || index > 10_000 || (tool.type !== undefined && tool.type !== "function")) fail();
        let call = this.calls.get(index);
        if (!call) { call = { id: "", name: "", arguments: "" }; this.calls.set(index, call); }
        if (tool.id !== undefined) {
          if (typeof tool.id !== "string" || (call.id && call.id !== tool.id)) fail();
          call.id = tool.id;
        }
        if (tool.function) {
          const fn = object(tool.function);
          if (fn.name !== undefined) {
            if (typeof fn.name !== "string") fail();
            if (call.name !== fn.name) call.name += fn.name;
          }
          if (fn.arguments !== undefined) {
            if (typeof fn.arguments !== "string") fail();
            call.arguments += fn.arguments;
          }
        }
      }
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      if (typeof choice.finish_reason !== "string" || this.reason) fail();
      this.reason = choice.finish_reason;
    }
  }
  finish(): CompletedResponse {
    if (!this.done || !this.reason) fail();
    if (this.reason !== "stop" && this.reason !== "tool_calls") throw new ModelFailure("provider-contract", "模型未完成响应或达到输出限制。");
    if ((this.reason === "tool_calls") !== (this.calls.size > 0)) fail();
    const events: ProviderEvent[] = [];
    const ids = new Set<string>();
    outputText(events, 0, this.content);
    const toolCalls: JsonValue[] = [];
    let index = 1;
    for (const [providerIndex, call] of [...this.calls].sort(([a], [b]) => a - b)) {
      outputTool(events, index++, call.id, call.name, call.arguments, ids, providerIndex);
      toolCalls.push({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } });
    }
    if (!events.length) fail();
    const message: JsonObject = { role: "assistant", content: this.content,
      ...(this.reasoning ? { reasoning_content: this.reasoning } : {}),
      ...(this.encrypted ? { encrypted_content: this.encrypted } : {}),
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
    return { id: this.id, items: [message], events, tools: ids.size > 0 };
  }
}
