import type { CanonicalRequest, ProviderAdapter, ProviderCallContext, ProviderCapabilities, ProviderEvent } from "./types";

export class FakeProvider implements ProviderAdapter {
  readonly id = "fake";
  readonly model = "deterministic";
  readonly requests: CanonicalRequest[] = [];
  private index = 0;

  constructor(private readonly responses: readonly (readonly ProviderEvent[])[]) {}

  capabilities(): ProviderCapabilities {
    return {
      nativeTools: true,
      toolChoice: new Set(["auto", "required", "specific", "none"]),
      strictJsonSchema: "enforced",
      parallelToolCalls: true,
      mixedTextAndToolBlocks: true,
      streamingToolArguments: true,
      nativeToolError: true,
      systemRole: "system",
      reasoningBlocks: true,
      promptCaching: false,
      responseResume: false,
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      usage: { input: true, output: true, cacheRead: false, cacheWrite: false, cost: false }
    };
  }

  async *stream(request: CanonicalRequest, context: ProviderCallContext): AsyncIterable<ProviderEvent> {
    context.usage.addRequest();
    this.requests.push(structuredClone(request));
    const response = this.responses[this.index++];
    if (!response) throw new Error("Fake Provider has no remaining response");
    for (const event of response) {
      if (context.signal.aborted) return;
      yield structuredClone(event);
    }
  }

  async countTokens(request: CanonicalRequest): Promise<{ inputTokens: number }> {
    return { inputTokens: Math.ceil(JSON.stringify(request.messages).length / 4) };
  }
}

export function toolCallEvents(callId: string, toolName: string, input: unknown): ProviderEvent[] {
  return [
    { type: "response-start", providerResponseId: `response-${callId}` },
    { type: "block-start", index: 0, block: "tool-call" },
    { type: "tool-call-start", index: 0, callId, toolName },
    { type: "tool-arguments-delta", index: 0, raw: JSON.stringify(input) },
    { type: "block-end", index: 0 },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    { type: "response-end", finishReason: "tool_calls" }
  ];
}
