import type { JsonValue } from "../shared/json";
import type { CanonicalMessage, CanonicalRequest } from "./types";

/** Private protocol state belongs only to live, provider-owned continuation. */
export function withoutPrivateContinuation(message: CanonicalMessage): CanonicalMessage {
  return message.role === "assistant"
    ? { ...message, content: message.content.filter((block) => block.type !== "reasoning" && block.type !== "opaque") }
    : message;
}

export function journalPayload(type: string, payload: JsonValue): JsonValue {
  if (type === "assistant/completed") return withoutPrivateContinuation(payload as unknown as CanonicalMessage) as unknown as JsonValue;
  if (type === "provider/requested") {
    const request = payload as unknown as CanonicalRequest;
    return { ...request, messages: request.messages.map(withoutPrivateContinuation) } as unknown as JsonValue;
  }
  return payload;
}
