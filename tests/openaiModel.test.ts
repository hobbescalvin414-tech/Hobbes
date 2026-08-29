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
    requireToolCall: true,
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
    expect(body.tools[0].function.strict).toBe(true);
    expect(body.tool_choice).toBe("required");
    expect(body.response_format).toBeUndefined();
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer test-secret");
  });

  it("preserves malformed tool arguments as a recoverable call error", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      model: "deepseek-chat",
      choices: [{
        finish_reason: "tool_calls",
        message: {
          content: null,
          tool_calls: [{ id: "bad-call", type: "function", function: { name: "readSelection", arguments: "{" } }]
        }
      }]
    }), { status: 200 }));
    const model = new OpenAICompatibleModel({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "test-secret",
      maxRetries: 0
    }, request);

    await expect(model.next(modelRequest())).resolves.toMatchObject({
      type: "tools",
      calls: [{ id: "bad-call", name: "readSelection", input: null, inputError: expect.any(String) }]
    });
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

    const recovered = model.next(modelRequest());
    await expect(recovered).resolves.toMatchObject({
      type: "done",
      output: "{\"question\":\"继续？\"}",
      usage: { providerRequests: 2 }
    });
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
      retryable: false,
      providerRequests: 1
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
      { role: "tool", callId: "call-7", name: "readSelection", content: { code: "invalid_tool_input", message: "unexpected field" }, isError: true }
    );

    await model.next(input);

    const body = JSON.parse(String(request.mock.calls[0]?.[1]?.body));
    expect(body.messages.at(-2).tool_calls[0].id).toBe("call-7");
    expect(body.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call-7" });
    expect(JSON.parse(body.messages.at(-1).content)).toEqual({
      ok: false,
      error: { code: "invalid_tool_input", message: "unexpected field" }
    });
  });

  it("recovers once from empty JSON-mode content and reports every provider request", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: "deepseek-chat",
        choices: [{ finish_reason: "stop", message: { content: "" } }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: "deepseek-chat",
        choices: [{ finish_reason: "stop", message: { content: "{\"question\":\"现在继续吗？\"}" } }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
      }), { status: 200 }));
    const model = new OpenAICompatibleModel({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "test-secret",
      maxRetries: 0
    }, request);

    await expect(model.next(modelRequest())).resolves.toMatchObject({
      type: "done",
      usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11, providerRequests: 2 }
    });
    expect(request).toHaveBeenCalledTimes(2);
    const recoveryBody = JSON.parse(String(request.mock.calls[1]?.[1]?.body));
    expect(recoveryBody.messages.at(-1).content).toContain("Call one of the available tools");
  });

  it("stops after one empty-content recovery", async () => {
    const empty = JSON.stringify({
      model: "deepseek-chat",
      choices: [{ finish_reason: "stop", message: { content: null } }]
    });
    const request = vi.fn<typeof fetch>().mockImplementation(async () => new Response(empty, { status: 200 }));
    const model = new OpenAICompatibleModel({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "test-secret",
      maxRetries: 2
    }, request);

    await expect(model.next(modelRequest())).rejects.toThrow("empty content after one recovery");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("honors Retry-After dates and lets cancellation interrupt the wait", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    try {
      const request = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response("busy", {
          status: 429,
          headers: { "retry-after": new Date(Date.now() + 4_000).toUTCString() }
        }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          model: "deepseek-chat",
          choices: [{ finish_reason: "stop", message: { content: "{\"question\":\"继续？\"}" } }]
        }), { status: 200 }));
      const model = new OpenAICompatibleModel({
        provider: "deepseek",
        baseURL: "https://api.deepseek.com",
        model: "deepseek-chat",
        apiKey: "test-secret",
        maxRetries: 1
      }, request);
      const input = modelRequest();
      input.deadline = Date.now() + 10_000;
      const result = model.next(input);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({ usage: { providerRequests: 2 } });

      const controller = new AbortController();
      const cancelledInput = modelRequest();
      cancelledInput.signal = controller.signal;
      cancelledInput.deadline = Date.now() + 120_000;
      const waitingRequest = vi.fn<typeof fetch>().mockResolvedValue(new Response("busy", {
        status: 429,
        headers: { "retry-after": "60" }
      }));
      const waitingModel = new OpenAICompatibleModel({
        provider: "deepseek",
        baseURL: "https://api.deepseek.com",
        model: "deepseek-chat",
        apiKey: "test-secret",
        maxRetries: 1
      }, waitingRequest);
      const waiting = waitingModel.next(cancelledInput);
      await Promise.resolve();
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ kind: "cancelled" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not wait past the task deadline for Retry-After", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("busy", {
      status: 429,
      headers: { "retry-after": "5" }
    }));
    const model = new OpenAICompatibleModel({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "test-secret",
      maxRetries: 1
    }, request);
    const input = modelRequest();
    input.deadline = Date.now() + 100;

    await expect(model.next(input)).rejects.toMatchObject({ kind: "deadline", providerRequests: 1 });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
