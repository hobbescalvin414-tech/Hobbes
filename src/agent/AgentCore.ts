import type { ModelGateway } from "./ModelGateway";
import type { TaskProfile } from "./TaskProfile";
import type { ToolContext, ToolRegistry, ToolResult } from "./ToolRegistry";
import type { JsonValue } from "../shared/json";

export type AgentResult<Output> = {
  output: Output;
  steps: number;
  tools: string[];
};

export class AgentCore {
  constructor(
    private readonly model: ModelGateway,
    private readonly tools: ToolRegistry
  ) {}

  async run<Output>(profile: TaskProfile<Output>, input: JsonValue, context: ToolContext): Promise<AgentResult<Output>> {
    const startedAt = Date.now();
    const toolResults: ToolResult[] = [];
    const usedTools: string[] = [];
    if (this.countTokens(input) > profile.limits.maxInputTokens) {
      throw new Error("Task input is too large");
    }

    for (let step = 1; step <= profile.limits.maxSteps; step += 1) {
      if (this.countTokens({ prompt: profile.prompt, input, toolResults }) > profile.limits.maxInputTokens) {
        throw new Error("Task input is too large");
      }
      const timeLeft = profile.limits.maxTimeMs - (Date.now() - startedAt);
      if (timeLeft <= 0) {
        throw new Error("Task timed out");
      }
      const next = await this.withTimeout(
        this.model.next({
          taskId: profile.id,
          prompt: profile.prompt,
          input,
          tools: profile.tools,
          toolResults
        }),
        timeLeft
      );
      if (next.type === "done") {
        if (this.countTokens(next.output) > profile.limits.maxOutputTokens) {
          throw new Error("Task output is too large");
        }
        return {
          output: profile.parseOutput(next.output),
          steps: step,
          tools: usedTools
        };
      }
      for (const call of next.calls) {
        const result = this.tools.run(call, profile.tools, profile.permissions, context);
        toolResults.push(result);
        usedTools.push(call.name);
      }
    }
    throw new Error("Task reached its step limit");
  }

  private countTokens(value: JsonValue): number {
    return Math.ceil(JSON.stringify(value).length / 4);
  }

  private async withTimeout<T>(promise: Promise<T>, timeMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Task timed out")), timeMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
