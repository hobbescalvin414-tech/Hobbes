import type { JsonObject, JsonValue } from "../../shared/json";
import type { CanonicalRequest, ProviderEvent, ProviderUsageDelta } from "../types";
import { type CompletedResponse, type ResponseReader, SseModelAdapter, outputText, outputTool, text, tokens, usage } from "./base";
import { fail, ModelFailure, object, providerError } from "./transport";

export class AnthropicMessagesAdapter extends SseModelAdapter {
  readonly api = "messages";
  protected path(): string { return "messages"; }
  protected reader(): ResponseReader { return new MessagesReader(); }
  protected body(request: CanonicalRequest): JsonObject {
    this.check(request);
    const messages: JsonObject[] = [];
    const system: string[] = [];
    const append = (role: string, content: JsonValue[]): void => {
      const last = messages.at(-1);
      if (last?.role === role && Array.isArray(last.content)) last.content.push(...content);
      else messages.push({ role, content: [...content] });
    };
    for (const message of request.messages) {
      if (message.role === "system") { system.push(text(message)); continue; }
      if (message.role === "assistant") {
        const replay = this.replay(message);
        if (replay) { append("assistant", replay); continue; }
        const content: JsonValue[] = [];
        for (const block of message.content) {
          if (block.type === "text") content.push({ type: "text", text: block.text });
          if (block.type === "tool_call") {
            if (!block.callId || !block.toolName || block.completeness !== "complete") fail();
            content.push({ type: "tool_use", id: block.callId, name: block.toolName, input: typeof block.rawInput === "string" ? JSON.parse(block.rawInput) as JsonValue : block.rawInput });
          }
        }
        append("assistant", content);
      } else if (message.role === "tool") {
        append("user", [{ type: "tool_result", tool_use_id: message.callId, is_error: message.status !== "ok", content: JSON.stringify({ status: message.status, content: message.content }) }]);
      } else append("user", [{ type: "text", text: text(message) }]);
    }
    return {
      model: this.model, system: system.join("\n\n"), messages,
      max_tokens: request.maxOutputTokens, stream: true, thinking: { type: "adaptive" },
      tools: this.tools(request).map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })),
      // Preserve adaptive thinking. Runtime enforces terminal requirements after auto selection.
      tool_choice: { type: "auto" }
    };
  }
}

type MessageBlock = { value: JsonObject; json: string; closed: boolean };
class MessagesReader implements ResponseReader {
  usage?: ProviderUsageDelta;
  private id?: string;
  private started = false;
  private stopped = false;
  private reason?: string;
  private blocks = new Map<number, MessageBlock>();
  private rawUsage: JsonObject = {};
  push(frame: JsonObject | "[DONE]"): void {
    if (frame === "[DONE]") fail();
    if (this.stopped) fail();
    if (frame.type === "ping") return;
    if (frame.type === "error") throw providerError(frame);
    if (frame.type === "message_start") {
      if (this.started) fail();
      this.started = true;
      const message = object(frame.message);
      this.id = typeof message.id === "string" ? message.id : undefined;
      if (message.usage) this.updateUsage(object(message.usage));
      return;
    }
    if (!this.started) fail();
    if (frame.type === "message_delta") {
      const delta = object(frame.delta);
      if (typeof delta.stop_reason === "string") this.reason = delta.stop_reason;
      if (frame.usage) this.updateUsage(object(frame.usage));
      return;
    }
    if (frame.type === "message_stop") { this.stopped = true; return; }
    const index = tokens(frame.index);
    if (index === undefined || index > 10_000) fail();
    if (frame.type === "content_block_start") {
      if (this.blocks.has(index) || index !== this.blocks.size) fail();
      const value = object(frame.content_block);
      if (!["text", "thinking", "redacted_thinking", "tool_use"].includes(String(value.type))) fail();
      this.blocks.set(index, { value: { ...value }, json: "", closed: false });
      return;
    }
    const block = this.blocks.get(index);
    if (!block || block.closed) fail();
    if (frame.type === "content_block_stop") {
      if (block.value.type === "tool_use" && block.json) {
        try { block.value.input = object(JSON.parse(block.json)); } catch { fail(); }
      }
      block.closed = true;
      return;
    }
    if (frame.type !== "content_block_delta") fail();
    const delta = object(frame.delta);
    if (delta.type === "text_delta" && block.value.type === "text" && typeof delta.text === "string") block.value.text = String(block.value.text ?? "") + delta.text;
    else if (delta.type === "thinking_delta" && block.value.type === "thinking" && typeof delta.thinking === "string") block.value.thinking = String(block.value.thinking ?? "") + delta.thinking;
    else if (delta.type === "signature_delta" && block.value.type === "thinking" && typeof delta.signature === "string") block.value.signature = String(block.value.signature ?? "") + delta.signature;
    else if (delta.type === "input_json_delta" && block.value.type === "tool_use" && typeof delta.partial_json === "string") block.json += delta.partial_json;
    else fail();
  }
  private updateUsage(delta: JsonObject): void {
    this.rawUsage = { ...this.rawUsage, ...delta };
    const raw = this.rawUsage;
    const input = tokens(raw.input_tokens);
    // Anthropic input_tokens excludes cache reads/writes; canonical input includes them exactly once.
    const cacheRead = tokens(raw.cache_read_input_tokens);
    const cacheWrite = tokens(raw.cache_creation_input_tokens);
    const totalInput = input === undefined ? undefined : input + (cacheRead ?? 0) + (cacheWrite ?? 0);
    this.usage = usage(totalInput, raw.output_tokens, { cacheRead, cacheWrite });
  }
  finish(): CompletedResponse {
    if (!this.stopped || !this.reason || [...this.blocks.values()].some((block) => !block.closed)) fail();
    if (this.reason !== "end_turn" && this.reason !== "tool_use") throw new ModelFailure("provider-contract", "模型未完成响应或达到输出限制。");
    const events: ProviderEvent[] = [];
    const ids = new Set<string>();
    const items = [...this.blocks.values()].map((block) => block.value);
    items.forEach((item, index) => {
      if (item.type === "text") outputText(events, index, item.text);
      else if (item.type === "tool_use") outputTool(events, index, item.id, item.name, object(item.input), ids);
      else if (item.type === "thinking" && (typeof item.signature !== "string" || !item.signature)) fail("模型缺少完整的思考签名。");
      else if (item.type === "redacted_thinking" && typeof item.data !== "string") fail();
    });
    if (!events.length || (this.reason === "tool_use") !== (ids.size > 0)) fail();
    return { id: this.id, items, events, tools: ids.size > 0 };
  }
}
