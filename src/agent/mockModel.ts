import type { ModelGateway, ModelRequest, ModelStep } from "./ModelGateway";

type StuckInput = {
  stage?: unknown;
  authorDifficulty?: unknown;
  recognition?: unknown;
  question?: unknown;
  authorReply?: unknown;
};

function getOutput(request: ModelRequest, name: string): string {
  const result = request.messages.findLast((item) => item.role === "tool" && item.name === name);
  return result?.role === "tool" && typeof result.content === "string" ? result.content : "";
}

function base() {
  return {
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, providerRequests: 1 },
    provenance: { provider: "mock", model: "deterministic" },
    finishReason: "stop",
    message: { role: "assistant" as const, content: null, toolCalls: [] }
  };
}

export class MockModel implements ModelGateway {
  readonly identity = { provider: "mock", model: "deterministic" };

  async next(request: ModelRequest): Promise<ModelStep> {
    if (request.task.id !== "stuck") {
      throw new Error(`Unknown task: ${request.task.id}`);
    }
    if (!request.messages.some((item) => item.role === "tool")) {
      const calls = [
        { id: "selection", name: "readSelection", input: {} },
        { id: "nearby", name: "readNearbyText", input: {} },
        { id: "notes", name: "readAuthorNotes", input: {} }
      ];
      return {
        ...base(),
        type: "tools",
        calls,
        finishReason: "tool_calls",
        message: { role: "assistant", content: null, toolCalls: calls }
      };
    }

    const userMessage = request.messages.find((item) => item.role === "user");
    const input = userMessage?.role === "user" ? JSON.parse(userMessage.content) as StuckInput : {};
    const quote = getOutput(request, "readSelection").trim();
    const shortQuote = quote.length > 28 ? `${quote.slice(0, 28)}…` : quote;
    const recognition = shortQuote
      ? `这段文字已经把“${shortQuote}”放在了当前叙述焦点。`
      : "这一处停顿已经形成了一个明确的叙述焦点。";

    if (input.stage === "reply") {
      const reply = typeof input.authorReply === "string" ? input.authorReply.trim() : "";
      const priorRecognition = typeof input.recognition === "string" ? input.recognition : recognition;
      return {
        ...base(),
        type: "done",
        output: {
          recognition: priorRecognition,
          question: null,
          intent: `这里的写作意图是：${reply}`,
          done: true,
          memoryCandidate: null
        },
        message: {
          role: "assistant",
          content: JSON.stringify({ recognition: priorRecognition, question: null, intent: `这里的写作意图是：${reply}`, done: true, memoryCandidate: null }),
          toolCalls: []
        }
      };
    }

    return {
      ...base(),
      type: "done",
      output: {
        recognition,
        question: "你现在最需要确定的是人物接下来想做什么，还是这一段该如何过渡？",
      intent: null,
      done: false,
      memoryCandidate: null
      },
      message: {
        role: "assistant",
        content: JSON.stringify({ recognition, question: "你现在最需要确定的是人物接下来想做什么，还是这一段该如何过渡？", intent: null, done: false, memoryCandidate: null }),
        toolCalls: []
      }
    };
  }
}
