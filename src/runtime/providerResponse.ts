import type { JsonValue } from "../shared/json";
import { RuntimeError } from "./runtimeError";
import { createCostAccumulator, createUsageAccumulator } from "./usage";
import type {
  AssistantContentBlock, CanonicalMessage, CanonicalRequest, ProviderAdapter, ProviderEvent,
  ProviderFinishReason, ProviderProgress, ProviderUsage, ToolCallBlock
} from "./types";

type ResponseBlock = {
  kind: "text" | "reasoning" | "tool-call" | "opaque";
  text: string;
  opaqueValue?: JsonValue;
  providerIndex?: number;
  callId?: string;
  toolName?: string;
  toolStarted: boolean;
  ended: boolean;
};

type AssembledResponse = {
  message: Extract<CanonicalMessage, { role: "assistant" }>;
  usage: ProviderUsage;
  estimatedCostUsd?: number;
};

export async function readProviderResponse(
  provider: ProviderAdapter,
  ids: { next(): string },
  request: CanonicalRequest,
  signal: AbortSignal,
  onProgress: (progress: ProviderProgress) => void
): Promise<AssembledResponse> {
  const blocks = new Map<number, ResponseBlock>();
  let finishReason: ProviderFinishReason | undefined;
  let responseId: string | undefined;
  let responseStarted = false;
  let responseEnded = false;
  const usage = createUsageAccumulator();
  const cost = createCostAccumulator();
  const stream = provider.stream(request, {
    invocationId: request.invocationId, requestId: request.requestId, attempt: 1, signal,
    resolvedCapabilities: provider.capabilities(request.model), usage, cost, onProgress
  });
  try {
    for await (const event of stream) {
      signal.throwIfAborted();
      if (responseEnded) throw new RuntimeError("provider-contract", "Provider emitted an event after response-end");
      if (event.type === "response-start") {
        if (responseStarted) throw new RuntimeError("provider-contract", "Provider emitted response-start more than once");
        responseStarted = true;
        responseId = event.providerResponseId;
        continue;
      }
      if (event.type === "transport-error") {
        throw transportError(event.error).withProviderDiagnostics(usage.snapshot(), cost.snapshotUsd());
      }
      if (!responseStarted) {
        throw new RuntimeError("provider-contract", "Provider emitted response content before response-start");
      }
      if (event.type === "response-end") {
        responseEnded = true;
        finishReason = event.finishReason;
      } else if (event.type === "usage") {
        usage.addUsage(event.usage);
      } else {
        consumeBlock(event, blocks);
      }
    }
    signal.throwIfAborted();
  } catch (cause) {
    if (signal.aborted) {
      const cancelled = signal.reason instanceof RuntimeError
        ? signal.reason
        : new RuntimeError("cancelled", signal.reason instanceof Error ? signal.reason.message : "Invocation cancelled");
      throw cancelled.withProviderDiagnostics(usage.snapshot(), cost.snapshotUsd());
    }
    throw cause;
  }
  if (!responseStarted) throw new RuntimeError("provider-contract", "Provider stream ended before response-start");
  if (!responseEnded || !finishReason) throw new RuntimeError("provider-contract", "Provider stream ended before response-end");
  if (finishReason === "cancelled") {
    throw new RuntimeError("cancelled", "Provider response was cancelled");
  }
  if (finishReason === "error") {
    throw new RuntimeError("provider-contract", "Provider ended the response with an error");
  }
  if (finishReason === "unknown") {
    throw new RuntimeError("provider-contract", "Provider ended the response without a usable finish reason");
  }
  if ([...blocks.values()].some((block) => !block.ended)) throw new RuntimeError("provider-contract", "Provider stream ended with an incomplete block");
  const content: AssistantContentBlock[] = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => {
    if (block.kind === "text") return { type: "text", text: block.text };
    if (block.kind === "reasoning") return { type: "reasoning", value: block.text };
    if (block.kind === "opaque") return { type: "opaque", value: block.opaqueValue ?? block.text };
    let parsedInput: JsonValue | undefined;
    let parseError: { code: string; message: string } | undefined;
    try { parsedInput = JSON.parse(block.text) as JsonValue; }
    catch { parseError = { code: "invalid-json", message: "工具参数不是有效的 JSON" }; }
    return { type: "tool_call", providerIndex: block.providerIndex, callId: block.callId, toolName: block.toolName, rawInput: block.text, parsedInput, parseError, completeness: "complete" };
  });
  const calls = content.filter((block): block is ToolCallBlock => block.type === "tool_call");
  if (finishReason === "length" && calls.length > 0) {
    throw new RuntimeError("provider-contract", "Provider truncated a tool call at its output limit");
  }
  const callIds = new Set<string>();
  for (const call of calls) {
    if (!call.callId || !call.toolName) {
      throw new RuntimeError("provider-contract", "Provider omitted tool call identity");
    }
    if (callIds.has(call.callId)) {
      throw new RuntimeError("provider-contract", `Provider reused tool call ID ${call.callId}`);
    }
    callIds.add(call.callId);
  }
  return {
    message: {
      id: ids.next(), role: "assistant", content, completeness: "complete", stop: finishReason,
      provider: { provider: provider.id, model: provider.model, responseId }
    },
    usage: usage.snapshot(),
    estimatedCostUsd: cost.snapshotUsd()
  };
}

function consumeBlock(event: Extract<ProviderEvent, { index: number }>, blocks: Map<number, ResponseBlock>): void {
  switch (event.type) {
    case "opaque-block": {
      if (blocks.has(event.index)) throw new RuntimeError("provider-contract", "Provider reused opaque block index");
      blocks.set(event.index, { kind: "opaque", text: "", opaqueValue: structuredClone(event.value), toolStarted: false, ended: true });
      break;
    }
    case "block-start": {
      if (blocks.has(event.index)) throw new RuntimeError("provider-contract", `Provider reused block index ${event.index}`);
      blocks.set(event.index, { kind: event.block, text: "", toolStarted: false, ended: false });
      break;
    }
    case "tool-call-start": {
      const block = blocks.get(event.index);
      if (!block || block.kind !== "tool-call") throw new RuntimeError("provider-contract", "Tool call started outside a tool block");
      if (block.ended) throw new RuntimeError("provider-contract", "Tool call started after its block ended");
      if (block.toolStarted) throw new RuntimeError("provider-contract", "Tool call started more than once");
      block.toolStarted = true; block.providerIndex = event.providerIndex; block.callId = event.callId; block.toolName = event.toolName; break;
    }
    case "text-delta": {
      const block = blocks.get(event.index);
      if (!block || block.kind !== "text") throw new RuntimeError("provider-contract", "Text delta has no text block");
      if (block.ended) throw new RuntimeError("provider-contract", "Text delta arrived after its block ended");
      block.text += event.text; break;
    }
    case "tool-arguments-delta": {
      const block = blocks.get(event.index);
      if (!block || block.kind !== "tool-call") throw new RuntimeError("provider-contract", "Tool arguments have no tool block");
      if (block.ended) throw new RuntimeError("provider-contract", "Tool arguments arrived after their block ended");
      if (!block.toolStarted) throw new RuntimeError("provider-contract", "Tool arguments arrived before the tool call started");
      block.text += event.raw; break;
    }
    case "reasoning-delta": {
      const block = blocks.get(event.index);
      if (!block || block.kind !== "reasoning") throw new RuntimeError("provider-contract", "Reasoning delta has no reasoning block");
      if (block.ended) throw new RuntimeError("provider-contract", "Reasoning delta arrived after its block ended");
      block.text += typeof event.value === "string" ? event.value : JSON.stringify(event.value); break;
    }
    case "block-end": {
      const block = blocks.get(event.index);
      if (!block) throw new RuntimeError("provider-contract", "Unknown block ended");
      if (block.ended) throw new RuntimeError("provider-contract", "Provider ended a block more than once");
      block.ended = true; break;
    }
  }
}

function transportError({ code, message }: Extract<ProviderEvent, { type: "transport-error" }>["error"]): RuntimeError {
  switch (code) {
    case "response-start":
    case "stream-idle":
      return new RuntimeError("deadline", message, code);
    case "cancelled":
    case "provider-network":
    case "authentication":
    case "rate-limit":
    case "billing":
    case "provider":
    case "capability":
      return new RuntimeError(code, message);
    default:
      return new RuntimeError("provider-contract", message);
  }
}
