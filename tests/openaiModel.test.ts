import { describe, expect, it, vi } from "vitest";
import { OpenAICompatibleModel } from "../src/agent/OpenAICompatibleModel";
import type { ModelRequest } from "../src/agent/ModelGateway";

function modelRequest(): ModelRequest {
  return {
    task: { id: "stuck", version: 1, promptVersion: "stuck-v1", schemaVersion: "stuck-output-v1" },
    messages: [
      { role: "system", content: "Help the author." },
      { role: "user", content: "{\"stage\":\"start\"}" }
    ],
    tools: [{
      name: "readSelection",
      description: "Read selected text.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false }
    }],
    outputSchema: {
      type: "object",
      properties: { question: { type: "string" } },
      required: ["question"],
      additionalProperties: false
    },
    maxOutputTokens: 200,
    signal: new AbortController().signal,
    deadline: Date.now() + 5_000
  };
}

describe("OpenAICompatibleModel", () => {
  it("sends tool JSON Schema and parses associated tool calls", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      id: "response-1",
      model: "deepseek-chat",
      choices: [{
        finish_reason: "tool_calls",
        message: {
          content: null,
          tool_calls: [{ id: "call-1", type: "function", function: { name: "readSelection", arguments: "{}" } }]
        }
      }],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const model = new OpenAICompatibleModel({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "test-secret",
      maxRetries: 0
    }, request);

    const result = await model.next(modelRequest());

    expect(result).toMatchObject({
      type: "tools",
      calls: [{ id: "call-1", name: "readSelection", input: {} }],
      usage: { totalTokens: 15 },
      provenance: { provider: "deepseek", model: "deepseek-chat", responseId: "response-1" }
    });
    const init = request.mock.calls[0]?.[1];
    const body = JSON.parse(String(init?.body));
    expect(body.tools[0].function.parameters).toEqual({ type: "object", properties: {}, additionalProperties: false });
    expect(body.messages[1].content).toContain('"question"');
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer test-secret");
  });

  it("retries a transient response but not authentication failures", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: "deepseek-chat",
        choices: [{ finish_reason: "stop", message: { content: "{\"question\":\"继续？\"}" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      }), { status: 200 }));
    const model = new OpenAICompatibleModel({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      apiKey: "test-secret",
      maxRetries: 1
    }, request);

    await expect(model.next(modelRequest())).resolves.toMatchObject({ type: "done", output: { question: "继续？" } });
    expect(request).toHaveBeenCalledTimes(2);

    const denied = new OpenAICompatibleModel({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "never-print-this",
      maxRetries: 2
    }, vi.fn<typeof fetch>().mockResolvedValue(new Response("denied", { status: 401 })));
    const deniedResult = denied.next(modelRequest());
    await expect(deniedResult).rejects.toMatchObject({
      kind: "authentication",
      retryable: false
    });
    await expect(deniedResult).rejects.not.toThrow("never-print-this");
  });

  it("preserves assistant tool calls and matching tool result IDs in provider history", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      model: "deepseek-chat",
      choices: [{ finish_reason: "stop", message: { content: "{\"question\":\"接下来呢？\"}" } }]
    }), { status: 200 }));
    const model = new OpenAICompatibleModel({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "test-secret",
      maxRetries: 0
    }, request);
    const input = modelRequest();
    input.messages.push(
      {
        role: "assistant",
        content: null,
        toolCalls: [{ id: "call-7", name: "readSelection", input: {} }]
      },
      { role: "tool", callId: "call-7", name: "readSelection", content: "一段正文" }
    );

    await model.next(input);

    const body = JSON.parse(String(request.mock.calls[0]?.[1]?.body));
    expect(body.messages.at(-2).tool_calls[0].id).toBe("call-7");
    expect(body.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call-7" });
  });
});
