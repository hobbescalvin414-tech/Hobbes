import type { JsonValue } from "../shared/json";
import { DomainError } from "../shared/domainError";
import type { AppendEvent } from "./journal";
import { addToolVersions } from "./runtimeEvidence";
import { RuntimeError } from "./runtimeError";
import type {
  CanonicalMessage,
  ProjectContext,
  RuntimeActivityEvent,
  RuntimeComponents,
  RuntimeDiagnosticError,
  RuntimeToolTrace,
  SourceVersion,
  TaskProfile,
  ToolContext, ToolGrant, ToolDefinition,
  ToolCallBlock,
  ToolResultMessage
} from "./types";

const TOOL_DEADLINE_MS = 5 * 60_000;

export const MODEL_TOOL_MESSAGES = {
  missingCallId: "Provider 未提供工具调用 ID。",
  missingToolName: "Provider 未提供工具名。",
  invalidSchema: "工具参数未通过本地 schema 校验。",
  notGranted: "当前任务未授予这个工具。",
  forbiddenEffect: "工具授权不允许此次访问或副作用。",
  unavailable: "工具不可用。",
  cancelled: "工具调用已取消",
  skipped: "工具调用因取消而跳过",
  executionFailed: "工具执行失败；本次调用没有产生可用结果。"
} as const;

type EmitActivity = (event: RuntimeActivityEvent) => void;

export function validateToolCall(
  call: ToolCallBlock,
  schema: { safeParse(value: unknown): { success: boolean; issues?: readonly { path:string }[] } },
  paths: string[] = []
): string | undefined {
  if (!call.callId) return MODEL_TOOL_MESSAGES.missingCallId;
  if (!call.toolName) return MODEL_TOOL_MESSAGES.missingToolName;
  if (call.parseError) return call.parseError.message;
  const parsed = schema.safeParse(call.parsedInput);
  if (!parsed.success) {
    for (const issue of parsed.issues?.slice(0,12) ?? []) {
      paths.push(/^[a-zA-Z0-9_.]{1,100}$/.test(issue.path) ? issue.path : "(root)");
    }
    return MODEL_TOOL_MESSAGES.invalidSchema;
  }
  return undefined;
}

export class RuntimeToolExecutor {
  constructor(
    private readonly components: RuntimeComponents,
    private readonly ids: { next(): string },
    private readonly clock: { now(): number }
  ) {}

  async execute<Input, Result>(
    task: TaskProfile<Input, Result>, calls: readonly ToolCallBlock[], project: ProjectContext, invocationId: string,
    requestId: string, signal: AbortSignal, messages: CanonicalMessage[], trace: RuntimeToolTrace[], errors: RuntimeDiagnosticError[],
    sourceVersions: SourceVersion[], append: AppendEvent, emit: EmitActivity, memoryEvidence?: ToolContext["memoryEvidence"]
  ): Promise<void> {
    for (const [index, call] of calls.entries()) {
      if (!call.callId) throw new RuntimeError("provider-contract", "Provider omitted the tool call ID");
      if (!call.toolName) throw new RuntimeError("provider-contract", "Provider omitted the tool name");
      if (signal.aborted) {
        await this.settleCancelled(calls.slice(index), "skipped", messages, trace, append, emit, invocationId);
        throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
      }
      const grant = task.tools.find((candidate) => candidate.toolName === call.toolName);
      const tool = this.components.tools.find((candidate) => candidate.name === call.toolName);
      const paths: string[] = [];
      let rejection: { message: string; retryableByModel: boolean } | undefined;
      if (!grant || !tool) {
        rejection = { message: MODEL_TOOL_MESSAGES.notGranted, retryableByModel: true };
      } else {
        const invalid = validateToolCall(call, tool.input, paths);
        if (invalid) rejection = { message: invalid, retryableByModel: true };
      }
      if (!rejection && tool && grant) rejection = toolRejection(tool,grant);
      const missing = !rejection && task.checkEvidence?.(call);
      if (missing) rejection = {message:missing,retryableByModel:true};
      if (rejection || !tool) {
        const result = this.error(
          call,
          rejection?.message ?? MODEL_TOOL_MESSAGES.unavailable,
          "invalid-tool-call",
          rejection?.retryableByModel ?? false
        );
        messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "rejected" });
        await append("tool/rejected", result as unknown as JsonValue, {requestId}, {
          paths, reason: !grant || !tool ? "not-granted" : missing ? "evidence" : paths.length ? "schema" : "invalid-call"
        });
        emit({ type: "tool/completed", invocationId, callId: call.callId, toolName: call.toolName, outcome: "rejected" });
        continue;
      }
      emit({
        type: "tool/requested",
        invocationId,
        callId: call.callId,
        toolName: call.toolName,
        activityKey: tool.activity?.key,
        resourceScope: tool.activity?.resourceType
      });
      await append("tool/requested", { callId: call.callId, toolName: call.toolName, requestId });
      const started = this.clock.now();
      const timing = () => ({ requestId, durationMs: this.clock.now() - started });
      try {
        const parsed = tool.input.parse(call.parsedInput);
        const context = { invocationId, requestId, signal, deadline: this.clock.now() + TOOL_DEADLINE_MS, project, memoryEvidence };
        const domain = await tool.validate?.(parsed, context);
        signal.throwIfAborted();
        if (domain && !domain.ok) {
          const result = this.error(call, domain.message, domain.code, domain.retryableByModel);
          messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "rejected" });
          await append("tool/rejected", result as unknown as JsonValue, timing());
          emit({ type: "tool/completed", invocationId, callId: call.callId, toolName: call.toolName, outcome: "rejected" });
          continue;
        }
        const rawOutput = await tool.run(parsed, context);
        signal.throwIfAborted();
        const output = tool.output.parse(rawOutput);
        addToolVersions(output, sourceVersions);
        const result: ToolResultMessage = {
          id: this.ids.next(), role: "tool", callId: call.callId, toolName: call.toolName, status: "ok",
          content: [{ type: "json", value: output as JsonValue }]
        };
        messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "ok" });
        await append("tool/completed", result as unknown as JsonValue, timing());
        emit({ type: "tool/completed", invocationId, callId: call.callId, toolName: call.toolName, outcome: "ok" });
      } catch (cause) {
        // The call already has a canonical result. A Journal/publication failure
        // must fail the Invocation, not turn a completed effect into a second result.
        if (trace.at(-1)?.callId === call.callId) {
          signal.throwIfAborted();
          throw cause;
        }
        if (signal.aborted) {
          await this.settleCancelled([call], "cancelled", messages, trace, append, emit, invocationId);
          await this.settleCancelled(calls.slice(index + 1), "skipped", messages, trace, append, emit, invocationId);
          throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
        }
        const diagnosticMessage = cause instanceof Error ? cause.message : MODEL_TOOL_MESSAGES.executionFailed;
        errors.push({ code: "tool", message: diagnosticMessage });
        const error: JsonValue = cause instanceof DomainError
          ? { code: cause.code, message: cause.message, retryableByModel: cause.retryableByModel }
          : { code: "tool-error", message: MODEL_TOOL_MESSAGES.executionFailed };
        const result: ToolResultMessage = {
          id: this.ids.next(), role: "tool", callId: call.callId, toolName: call.toolName, status: "error",
          content: [{ type: "json", value: { error } }]
        };
        messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "error" });
        await append("tool/completed", result as unknown as JsonValue, timing());
        emit({ type: "tool/completed", invocationId, callId: call.callId, toolName: call.toolName, outcome: "error" });
      }
    }
  }

  async reject(
    calls: readonly ToolCallBlock[], reason: string, messages: CanonicalMessage[], trace: RuntimeToolTrace[],
    append: AppendEvent, emit: EmitActivity, invocationId: string
  ): Promise<void> {
    for (const call of calls) {
      if (!call.callId || !call.toolName) throw new RuntimeError("provider-contract", "Provider omitted call identity");
      const result = this.error(call, reason);
      messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "rejected" });
      await append("tool/rejected", result as unknown as JsonValue);
      emit({ type: "tool/completed", invocationId, callId: call.callId, toolName: call.toolName, outcome: "rejected" });
    }
  }

  private async settleCancelled(
    calls: readonly ToolCallBlock[], status: "cancelled" | "skipped", messages: CanonicalMessage[], trace: RuntimeToolTrace[],
    append: AppendEvent, emit: EmitActivity, invocationId: string
  ): Promise<void> {
    for (const call of calls) {
      if (!call.callId || !call.toolName) throw new RuntimeError("provider-contract", "Provider omitted call identity");
      const result: ToolResultMessage = {
        id: this.ids.next(), role: "tool", callId: call.callId, toolName: call.toolName, status,
        content: [{ type: "json", value: { error: { code: status, message: status === "cancelled" ? MODEL_TOOL_MESSAGES.cancelled : MODEL_TOOL_MESSAGES.skipped } } }]
      };
      messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: status });
      await append("tool/completed", result as unknown as JsonValue);
      emit({ type: "tool/completed", invocationId, callId: call.callId, toolName: call.toolName, outcome: status });
    }
  }

  error(call: ToolCallBlock, message: string, code = "invalid-tool-call", retryableByModel = true): ToolResultMessage {
    if (!call.callId || !call.toolName) throw new RuntimeError("provider-contract", "Cannot return a result without call identity");
    return {
      id: this.ids.next(), role: "tool", callId: call.callId, toolName: call.toolName, status: "rejected",
      content: [{ type: "json", value: { error: { code, message, retryableByModel } } }]
    };
  }
}

// Used both for advertised schemas and for calls returned by the provider.
export function toolRejection(tool: ToolDefinition<unknown,unknown>, grant: ToolGrant) {
  if (!grant.allowedEffects.includes(tool.effect) || tool.access.some(scope => !grant.access.includes(scope))) {
    return { message: MODEL_TOOL_MESSAGES.forbiddenEffect, retryableByModel:false };
  }
  const approval = tool.approval === "explicit-author-confirmation" ? tool.approval : (grant.approvalOverride ?? tool.approval);
  if (approval === "per-call" || approval === "explicit-author-confirmation") {
    return {
      message: `工具需要${approval === "per-call" ? "逐次确认" : "作者明确确认"}，但本次调用无法获得该确认。`,
      retryableByModel:false
    };
  }
}
