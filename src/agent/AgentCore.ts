import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentError, abortError } from "./AgentError";
import type { ModelGateway, ModelMessage, ModelProvenance, ModelUsage } from "./ModelGateway";
import type { TaskProfile } from "./TaskProfile";
import type { ToolContext, ToolRegistry } from "./ToolRegistry";
import type { JsonValue } from "../shared/json";

export type AgentStep = {
  number: number;
  finishReason: string;
  toolCalls: { id: string; name: string }[];
};

export type AgentSummary = {
  invocationId: string;
  taskId: string;
  taskVersion: number;
  promptVersion: string;
  schemaVersion: string;
  provider: string;
  model: string;
  responseIds: string[];
  finishReason: string;
  inputRevision?: number;
  startedAt: string;
  finishedAt: string;
  usage: ModelUsage & { loopCalls: number };
};

export type AgentResult<Output> = {
  output: Output;
  steps: number;
  tools: string[];
  messages: ModelMessage[];
  history: AgentStep[];
  summary: AgentSummary;
};

export type AgentRunOptions = {
  signal?: AbortSignal;
  inputRevision?: number;
};

export class AgentCore {
  constructor(
    private readonly model: ModelGateway,
    private readonly tools: ToolRegistry
  ) {}

  async run<Output>(
    profile: TaskProfile<Output>,
    input: JsonValue,
    context: ToolContext,
    options: AgentRunOptions = {}
  ): Promise<AgentResult<Output>> {
    const invocationId = randomUUID();
    const startedAtMs = Date.now();
    const deadline = startedAtMs + profile.limits.maxTimeMs;
    const controller = new AbortController();
    const cancel = (): void => controller.abort(options.signal?.reason ?? new AgentError("cancelled", "Task was cancelled"));
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    const timer = setTimeout(
      () => controller.abort(new AgentError("deadline", "Task deadline exceeded")),
      profile.limits.maxTimeMs
    );
    const messages: ModelMessage[] = [
      { role: "system", content: profile.prompt },
      { role: "user", content: JSON.stringify(input) }
    ];
    const usedTools: string[] = [];
    const history: AgentStep[] = [];
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, providerRequests: 0, loopCalls: 0 };
    const provenances: ModelProvenance[] = [];

    try {
      this.checkInputBudget(messages, profile.limits.maxInputTokens);
      for (let step = 1; step <= profile.limits.maxSteps; step += 1) {
        if (controller.signal.aborted) throw abortError(controller.signal);
        this.checkInputBudget(messages, profile.limits.maxInputTokens);
        const next = await this.model.next({
          task: {
            id: profile.id,
            version: profile.version,
            promptVersion: profile.promptVersion,
            schemaVersion: profile.schemaVersion
          },
          messages,
          tools: this.tools.definitions(profile.tools, profile.capabilities),
          outputSchema: profile.outputSchema,
          maxOutputTokens: profile.limits.maxOutputTokens,
          signal: controller.signal,
          deadline
        });
        usage.inputTokens += next.usage.inputTokens;
        usage.outputTokens += next.usage.outputTokens;
        usage.totalTokens += next.usage.totalTokens;
        usage.providerRequests += next.usage.providerRequests;
        usage.loopCalls += 1;
        provenances.push(next.provenance);
        messages.push(next.message);
        history.push({
          number: step,
          finishReason: next.finishReason,
          toolCalls: next.type === "tools" ? next.calls.map(({ id, name }) => ({ id, name })) : []
        });

        if (next.type === "done") {
          if (this.countTokens(next.output) > profile.limits.maxOutputTokens) {
            throw new AgentError("budget", "Task output is too large");
          }
          let output: Output;
          try {
            output = profile.parseOutput(next.output);
          } catch (cause) {
            throw new AgentError("validation", "Model output did not match the task schema", false, { cause });
          }
          const provenance = provenances.at(-1) ?? { provider: "unknown", model: "unknown" };
          return {
            output,
            steps: step,
            tools: usedTools,
            messages,
            history,
            summary: {
              invocationId,
              taskId: profile.id,
              taskVersion: profile.version,
              promptVersion: profile.promptVersion,
              schemaVersion: profile.schemaVersion,
              provider: provenance.provider,
              model: provenance.model,
              responseIds: provenances.flatMap((item) => item.responseId ? [item.responseId] : []),
              finishReason: next.finishReason,
              inputRevision: options.inputRevision,
              startedAt: new Date(startedAtMs).toISOString(),
              finishedAt: new Date().toISOString(),
              usage
            }
          };
        }

        if (usedTools.length + next.calls.length > profile.limits.maxToolCalls) {
          throw new AgentError("budget", "Task reached its tool call limit");
        }
        for (const call of next.calls) {
          const result = await this.tools.run(call, profile.tools, profile.capabilities, {
            ...context,
            signal: controller.signal,
            deadline
          });
          usedTools.push(call.name);
          messages.push({ role: "tool", callId: result.id, name: result.name, content: result.output });
        }
      }
      throw new AgentError("budget", "Task reached its step limit");
    } catch (cause) {
      if (controller.signal.aborted) throw abortError(controller.signal);
      if (cause instanceof AgentError) throw cause;
      if (cause instanceof z.ZodError) {
        throw new AgentError("validation", "Model output did not match the task schema", false, { cause });
      }
      throw new AgentError("provider", "Agent invocation failed", false, { cause });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
    }
  }

  private checkInputBudget(messages: ModelMessage[], maxTokens: number): void {
    if (this.countTokens(messages as unknown as JsonValue) > maxTokens) {
      throw new AgentError("budget", "Task input is too large");
    }
  }

  private countTokens(value: JsonValue): number {
    return Math.ceil(JSON.stringify(value).length / 4);
  }
}
