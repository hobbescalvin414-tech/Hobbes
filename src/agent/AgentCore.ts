import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentError, abortError } from "./AgentError";
import type { ModelGateway, ModelMessage, ModelProvenance, ModelUsage } from "./ModelGateway";
import type { TaskProfile } from "./TaskProfile";
import type { ToolContext, ToolRegistry } from "./ToolRegistry";
import type { JsonValue } from "../shared/json";
import type {
  InvocationRecord,
  InvocationSink,
  InvocationStatus,
  InvocationToolOutcome
} from "../domain/invocation";

export type AgentStep = {
  number: number;
  mode: "explore" | "complete";
  finishReason: string;
  toolCalls: { name: string; outcome: InvocationToolOutcome }[];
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
    private readonly tools: ToolRegistry,
    private readonly invocationSink?: InvocationSink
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
    const toolCallCounts = new Map<string, number>();
    let explorationRepairAttempts = 0;
    let completionRepairAttempts = 0;
    let explorationSteps = 0;
    let step = 0;

    try {
      this.checkInputBudget(messages, profile.limits.maxInputTokens);
      for (;;) {
        if (controller.signal.aborted) throw abortError(controller.signal);
        this.checkInputBudget(messages, profile.limits.maxInputTokens);
        const readTools = this.tools
          .definitions(profile.tools, profile.capabilities)
          .filter((tool) => tool.maxCalls === undefined || (toolCallCounts.get(tool.name) ?? 0) < tool.maxCalls);
        const completionOnly = explorationSteps >= profile.limits.maxExplorationSteps || readTools.length === 0;
        const maxLoopCalls = profile.limits.maxExplorationSteps + profile.limits.maxRepairAttempts + 1;
        if (step >= maxLoopCalls) {
          throw new AgentError("validation", `Model did not call ${profile.completionTool.name} after bounded exploration and repair`);
        }
        step += 1;
        if (!completionOnly) explorationSteps += 1;
        const offeredTools = completionOnly ? [] : readTools;
        const next = await this.model.next({
          task: {
            id: profile.id,
            version: profile.version,
            promptVersion: profile.promptVersion,
            schemaVersion: profile.schemaVersion
          },
          messages,
          tools: [
            ...offeredTools,
            {
              name: profile.completionTool.name,
              description: profile.completionTool.description,
              inputSchema: profile.completionTool.inputSchema
            }
          ],
          requireToolCall: true,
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
        const currentStep: AgentStep = {
          number: step,
          mode: completionOnly ? "complete" : "explore",
          finishReason: next.finishReason,
          toolCalls: next.type === "tools" ? next.calls.map(({ name }) => ({ name, outcome: "rejected" })) : []
        };
        history.push(currentStep);

        if (next.type === "done") {
          const message = `Finish by calling ${profile.completionTool.name}; plain assistant text cannot complete this task.`;
          if (completionOnly) {
            completionRepairAttempts = this.requestRepair(
              messages,
              completionRepairAttempts,
              profile.limits.maxRepairAttempts,
              message
            );
          } else {
            explorationRepairAttempts = this.requestExplorationRepair(
              messages,
              explorationRepairAttempts,
              message
            );
            if (explorationRepairAttempts > profile.limits.maxRepairAttempts) {
              explorationSteps = profile.limits.maxExplorationSteps;
            }
          }
          continue;
        }

        if (usedTools.length + next.calls.length > profile.limits.maxToolCalls) {
          throw new AgentError("budget", "Task reached its tool call limit");
        }
        for (const [callIndex, call] of next.calls.entries()) {
          usedTools.push(call.name);
          if (call.name === profile.completionTool.name) {
            if (next.calls.length !== 1) {
              this.setOutcome(currentStep, callIndex, "rejected");
              completionRepairAttempts = this.pushToolError(
                messages,
                call.id,
                call.name,
                "The completion tool must be called alone, after all required reads finish.",
                completionRepairAttempts,
                profile.limits.maxRepairAttempts
              );
              continue;
            }
            if (call.inputError) {
              this.setOutcome(currentStep, callIndex, "rejected");
              completionRepairAttempts = this.pushToolError(
                messages,
                call.id,
                call.name,
                `Arguments are not valid JSON: ${call.inputError}`,
                completionRepairAttempts,
                profile.limits.maxRepairAttempts
              );
              continue;
            }
            let output: Output;
            try {
              output = profile.completionTool.parseInput(call.input);
            } catch (cause) {
              this.setOutcome(currentStep, callIndex, "rejected");
              completionRepairAttempts = this.pushToolError(
                messages,
                call.id,
                call.name,
                this.validationMessage(cause),
                completionRepairAttempts,
                profile.limits.maxRepairAttempts
              );
              continue;
            }
            if (this.countTokens(call.input) > profile.limits.maxOutputTokens) {
              throw new AgentError("budget", "Task output is too large");
            }
            this.setOutcome(currentStep, callIndex, "completed");
            return this.succeed(
              output,
              step,
              profile,
              context,
              options,
              invocationId,
              startedAtMs,
              next.finishReason,
              usedTools,
              messages,
              history,
              usage,
              provenances
            );
          }
          const offeredTool = offeredTools.find((tool) => tool.name === call.name);
          const callLimitReached = offeredTool?.maxCalls !== undefined
            && (toolCallCounts.get(call.name) ?? 0) >= offeredTool.maxCalls;
          if (!offeredTool || callLimitReached) {
            this.setOutcome(currentStep, callIndex, "rejected");
            const message = completionOnly
              ? `Only ${profile.completionTool.name} is available now; finish the task.`
              : profile.tools.includes(call.name)
                ? `${call.name} was already read and cannot be called again; use the existing result.`
                : `${call.name} is not available for this task.`;
            if (completionOnly) {
              completionRepairAttempts = this.pushToolError(
                messages,
                call.id,
                call.name,
                message,
                completionRepairAttempts,
                profile.limits.maxRepairAttempts
              );
            } else {
              explorationRepairAttempts = this.pushExplorationToolError(
                messages,
                call.id,
                call.name,
                message,
                explorationRepairAttempts
              );
              if (explorationRepairAttempts > profile.limits.maxRepairAttempts) {
                explorationSteps = profile.limits.maxExplorationSteps;
              }
            }
            continue;
          }
          if (call.inputError) {
            this.setOutcome(currentStep, callIndex, "rejected");
            explorationRepairAttempts = this.pushExplorationToolError(
              messages,
              call.id,
              call.name,
              `Arguments are not valid JSON: ${call.inputError}`,
              explorationRepairAttempts
            );
            if (explorationRepairAttempts > profile.limits.maxRepairAttempts) {
              explorationSteps = profile.limits.maxExplorationSteps;
            }
            continue;
          }
          try {
            const result = await this.tools.run(call, profile.tools, profile.capabilities, {
              ...context,
              signal: controller.signal,
              deadline
            });
            toolCallCounts.set(call.name, (toolCallCounts.get(call.name) ?? 0) + 1);
            this.setOutcome(currentStep, callIndex, "succeeded");
            messages.push({ role: "tool", callId: result.id, name: result.name, content: result.output });
          } catch (cause) {
            if (controller.signal.aborted) throw abortError(controller.signal);
            const error = cause instanceof AgentError ? cause : new AgentError("tool", `Tool failed: ${call.name}`, false, { cause });
            if (error.kind === "deadline" || error.kind === "cancelled") throw error;
            this.setOutcome(currentStep, callIndex, "failed");
            explorationRepairAttempts = this.pushExplorationToolError(
              messages,
              call.id,
              call.name,
              error.message,
              explorationRepairAttempts
            );
            if (explorationRepairAttempts > profile.limits.maxRepairAttempts) {
              explorationSteps = profile.limits.maxExplorationSteps;
            }
          }
        }
      }
    } catch (cause) {
      const error = controller.signal.aborted
        ? abortError(controller.signal)
        : cause instanceof AgentError
          ? cause
          : cause instanceof z.ZodError
            ? new AgentError("validation", "Model output did not match the task schema", false, { cause })
            : new AgentError("provider", "Agent invocation failed", false, { cause });
      usage.providerRequests += error.providerRequests;
      usage.inputTokens += error.inputTokens;
      usage.outputTokens += error.outputTokens;
      usage.totalTokens += error.totalTokens;
      const provenance = provenances.at(-1) ?? this.model.identity ?? { provider: "unknown", model: "unknown" };
      this.recordInvocation({
        id: invocationId,
        projectId: context.document.projectId,
        taskId: profile.id,
        taskVersion: profile.version,
        promptVersion: profile.promptVersion,
        schemaVersion: profile.schemaVersion,
        provider: provenance.provider,
        model: provenance.model,
        loopCalls: usage.loopCalls,
        providerRequests: usage.providerRequests,
        toolNames: [...usedTools],
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        inputRevision: options.inputRevision,
        status: this.invocationStatus(error),
        errorKind: error.kind,
        errorMessage: error.message,
        trace: history,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date().toISOString()
      });
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
    }
  }

  private setOutcome(step: AgentStep, callIndex: number, outcome: InvocationToolOutcome): void {
    const call = step.toolCalls[callIndex];
    if (call) call.outcome = outcome;
  }

  private checkInputBudget(messages: ModelMessage[], maxTokens: number): void {
    if (this.countTokens(messages as unknown as JsonValue) > maxTokens) {
      throw new AgentError("budget", "Task input is too large");
    }
  }

  private requestRepair(
    messages: ModelMessage[],
    attempts: number,
    maxAttempts: number,
    message: string
  ): number {
    const next = attempts + 1;
    if (next > maxAttempts) throw new AgentError("validation", "Model could not produce a valid task result");
    messages.push({ role: "user", content: message });
    return next;
  }

  private requestExplorationRepair(
    messages: ModelMessage[],
    attempts: number,
    message: string
  ): number {
    messages.push({ role: "user", content: message });
    return attempts + 1;
  }

  private pushToolError(
    messages: ModelMessage[],
    callId: string,
    name: string,
    message: string,
    attempts: number,
    maxAttempts: number
  ): number {
    const next = attempts + 1;
    messages.push({
      role: "tool",
      callId,
      name,
      content: { code: "invalid_tool_input", message },
      isError: true
    });
    if (next > maxAttempts) throw new AgentError("validation", "Model could not repair invalid tool input");
    return next;
  }

  private pushExplorationToolError(
    messages: ModelMessage[],
    callId: string,
    name: string,
    message: string,
    attempts: number
  ): number {
    messages.push({
      role: "tool",
      callId,
      name,
      content: { code: "invalid_tool_input", message },
      isError: true
    });
    return attempts + 1;
  }

  private validationMessage(cause: unknown): string {
    if (cause instanceof z.ZodError) {
      return cause.issues.map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join(".") : "input";
        return `${path}: ${issue.message}`;
      }).join("; ");
    }
    return cause instanceof Error ? cause.message : "Tool input did not match its schema";
  }

  private succeed<Output>(
    output: Output,
    step: number,
    profile: TaskProfile<Output>,
    context: ToolContext,
    options: AgentRunOptions,
    invocationId: string,
    startedAtMs: number,
    finishReason: string,
    usedTools: string[],
    messages: ModelMessage[],
    history: AgentStep[],
    usage: ModelUsage & { loopCalls: number },
    provenances: ModelProvenance[]
  ): AgentResult<Output> {
    const provenance = provenances.at(-1) ?? { provider: "unknown", model: "unknown" };
    const result: AgentResult<Output> = {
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
        finishReason,
        inputRevision: options.inputRevision,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date().toISOString(),
        usage
      }
    };
    this.recordInvocation({
      id: invocationId,
      projectId: context.document.projectId,
      taskId: profile.id,
      taskVersion: profile.version,
      promptVersion: profile.promptVersion,
      schemaVersion: profile.schemaVersion,
      provider: result.summary.provider,
      model: result.summary.model,
      loopCalls: usage.loopCalls,
      providerRequests: usage.providerRequests,
      toolNames: [...usedTools],
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      inputRevision: options.inputRevision,
      status: "succeeded",
      trace: history,
      startedAt: result.summary.startedAt,
      finishedAt: result.summary.finishedAt
    });
    return result;
  }

  private countTokens(value: JsonValue): number {
    return Math.ceil(JSON.stringify(value).length / 4);
  }

  private invocationStatus(error: AgentError): InvocationStatus {
    if (error.kind === "cancelled") return "cancelled";
    if (error.kind === "deadline") return "deadline";
    return "failed";
  }

  private recordInvocation(record: InvocationRecord): void {
    try {
      this.invocationSink?.recordInvocation(record);
    } catch {
      // Audit persistence must never block writing or change task authority.
    }
  }
}
