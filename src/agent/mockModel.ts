import type { ModelGateway, ModelRequest, ModelStep } from "./ModelGateway";

type StuckInput = {
  stage?: unknown;
  reply?: unknown;
};

function getOutput(request: ModelRequest, name: string): string {
  const result = request.toolResults.find((item) => item.name === name);
  return typeof result?.output === "string" ? result.output : "";
}

export class MockModel implements ModelGateway {
  async next(request: ModelRequest): Promise<ModelStep> {
    if (request.taskId !== "stuck") {
      throw new Error(`Unknown task: ${request.taskId}`);
    }
    if (request.toolResults.length === 0) {
      return {
        type: "tools",
        calls: [
          { id: "selection", name: "readSelection", input: null },
          { id: "nearby", name: "readNearbyText", input: null },
          { id: "notes", name: "readAuthorNotes", input: null }
        ]
      };
    }

    const input = request.input as StuckInput;
    const quote = getOutput(request, "readSelection").trim();
    const shortQuote = quote.length > 28 ? `${quote.slice(0, 28)}…` : quote;
    const recognition = shortQuote
      ? `这段文字已经把“${shortQuote}”放在了当前叙述焦点。`
      : "这一处停顿已经形成了一个明确的叙述焦点。";

    if (input.stage === "reply") {
      const reply = typeof input.reply === "string" ? input.reply.trim() : "";
      return {
        type: "done",
        output: {
          recognition,
          question: null,
          intent: `这里的写作意图是：${reply}`,
          done: true
        }
      };
    }

    return {
      type: "done",
      output: {
        recognition,
        question: "你现在最需要确定的是人物接下来想做什么，还是这一段该如何过渡？",
        intent: null,
        done: false
      }
    };
  }
}
