import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AgentRuntime,
  DeepSeekChatAdapter,
  MemoryExecutionJournal,
  OpenAICompatibleChatAdapter,
  deepSeekCapabilities,
  defineSchema,
  type CanonicalRequest,
  type CostAccumulator,
  type ProviderCallContext,
  type ProviderUsage,
  type UsageAccumulator
} from "../src/runtime";

const request: CanonicalRequest = {
  invocationId: "invocation",
  requestId: "request",
  model: "deepseek-chat",
  messages: [{ id: "system", role: "system", content: [{ type: "text", text: "System rules" }] }],
  tools: [],
  primaryTerminal: {
    name: "finish",
    description: "Finish",
    inputSchema: {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false
    }
  },
  toolChoice: "required",
  maxOutputTokens: 256
};

function context(): ProviderCallContext {
  const usage: ProviderUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, providerRequests: 0 };
  const usageAccumulator: UsageAccumulator = {
    addRequest: () => { usage.providerRequests += 1; },
    addUsage: (delta) => {
      usage.inputTokens += delta.inputTokens;
      usage.outputTokens += delta.outputTokens;
      usage.totalTokens += delta.totalTokens;
    },
    snapshot: () => ({ ...usage })
  };
  const costAccumulator: CostAccumulator = {
    addUsd: () => undefined,
    snapshotUsd: () => undefined
  };
  return {
    invocationId: "invocation",
    requestId: "request",
    attempt: 1,
    signal: new AbortController().signal,
    resolvedCapabilities: deepSeekCapabilities(),
    usage: usageAccumulator,
    cost: costAccumulator
  };
}

function sse(...values: unknown[]): Response {
  return new Response(values.map((value) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`).join(""));
}

describe("OpenAI-compatible Provider conformance", () => {
  it("honors the configured developer system-role capability", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(sse(
      {
        choices: [{
          delta: { tool_calls: [{ index: 0, id: "terminal", function: { name: "finish", arguments: '{"answer":"ok"}' } }] },
          finish_reason: "tool_calls"
        }]
      },
      "[DONE]"
    ));
    const adapter = new OpenAICompatibleChatAdapter({
      provider: "configured",
      baseURL: "https://example.invalid/v1",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 0,
      capabilities: { ...deepSeekCapabilities(), systemRole: "developer" }
    }, fetcher);

    for await (const event of adapter.stream(request, context())) {
      // Drain the successful response so the outbound request can be inspected.
      void event;
    }

    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.messages[0]).toMatchObject({ role: "developer", content: "System rules" });
  });

  it("keeps incremental reasoning private while completing and journaling the terminal", async () => {
    const adapter = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 0
    }, vi.fn<typeof fetch>().mockResolvedValue(sse(
      { choices: [{ delta: { reasoning_content: "first" }, finish_reason: null }] },
      { choices: [{ delta: { reasoning_content: "second" }, finish_reason: null }] },
      {
        choices: [{
          delta: { tool_calls: [{ index: 0, id: "terminal", function: { name: "finish", arguments: '{"answer":"ok"}' } }] },
          finish_reason: "tool_calls"
        }]
      },
      "[DONE]"
    )));
    const journal = new MemoryExecutionJournal();
    const schema = defineSchema("1", z.object({ answer: z.string() }).strict());
    const runtime = new AgentRuntime({ provider: adapter, tools: [], executionJournal: journal });

    const outcome = await runtime.start({
      id: "reasoning-conformance",
      version: "1",
      input: schema,
      objective: "Finish.",
      instructions: [],
      context: { contributors: [], availableSources: [] },
      tools: [],
      primaryTerminal: { name: "finish", description: "Finish", input: schema },
      providerRequirements: ["native-tools", "required-tool-choice"],
      activityMappingKey: "test",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    }, { answer: "input" }, { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 }).result;

    const assistant = (await journal.read(outcome.diagnostics.invocationId))
      .find((event) => event.type === "assistant/completed");
    expect(assistant?.payload).toMatchObject({
      content: expect.arrayContaining([expect.objectContaining({ type: "tool_call", callId: "terminal" })])
    });
    expect(JSON.stringify(await journal.read(outcome.diagnostics.invocationId))).not.toContain("firstsecond");
  });

  it("does not send canonical reasoning fields to a generic OpenAI-compatible provider", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(sse(
      {
        choices: [{
          delta: { tool_calls: [{ index: 0, id: "terminal", function: { name: "finish", arguments: '{"answer":"ok"}' } }] },
          finish_reason: "tool_calls"
        }]
      },
      "[DONE]"
    ));
    const adapter = new OpenAICompatibleChatAdapter({
      provider: "configured",
      baseURL: "https://example.invalid/v1",
      model: "deepseek-chat",
      apiKey: "secret",
      maxRetries: 0,
      capabilities: deepSeekCapabilities()
    }, fetcher);
    const continuation: CanonicalRequest = {
      ...request,
      messages: [{
        id: "assistant",
        role: "assistant",
        completeness: "complete",
        stop: "tool_calls",
        provider: { provider: "configured", model: "deepseek-chat" },
        content: [
          { type: "reasoning", value: "provider-private-state" },
          { type: "tool_call", callId: "call", toolName: "finish", rawInput: '{"answer":"ok"}', parsedInput: { answer: "ok" }, completeness: "complete" }
        ]
      }]
    };

    for await (const event of adapter.stream(continuation, context())) void event;

    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.messages[0].reasoning_content).toBeUndefined();
    expect(JSON.stringify(body.messages[0])).not.toContain("provider-private-state");
  });
});
