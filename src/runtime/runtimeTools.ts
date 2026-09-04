import type { JsonValue } from "../shared/json";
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
  ToolCallBlock,
  ToolResultMessage
} from "./types";

const TOOL_DEADLINE_MS = 5 * 60_000;

type AppendEvent = (type: string, payload: JsonValue) => Promise<void>;
type EmitActivity = (event: RuntimeActivityEvent) => void;

export function validateToolCall(
  call: ToolCallBlock,
  schema: { safeParse(value: unknown): { success: boolean } }
): string | undefined {
  if (!call.callId) return "Provider omitted the tool call ID.";
  if (!call.toolName) return "Provider omitted the tool name.";
  if (call.parseError) return call.parseError.message;
  if (!schema.safeParse(call.parsedInput).success) return "Tool arguments failed local schema validation.";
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
    sourceVersions: SourceVersion[], append: AppendEvent, emit: EmitActivity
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
      let rejection: { message: string; retryableByModel: boolean } | undefined;
      if (!grant || !tool) {
        rejection = { message: "Tool is not granted for this task.", retryableByModel: true };
      } else {
        const invalid = validateToolCall(call, tool.input);
        if (invalid) rejection = { message: invalid, retryableByModel: true };
      }
      if (!rejection && tool && grant) {
        if (!grant.allowedEffects.includes(tool.effect) || tool.access.some((scope) => !grant.access.includes(scope))) {
          rejection = { message: "Tool grant does not permit this access or effect.", retryableByModel: false };
        }
        const approval = tool.approval === "explicit-author-confirmation"
          ? tool.approval
          : (grant.approvalOverride ?? tool.approval);
        if (!rejection && (approval === "per-call" || approval === "explicit-author-confirmation")) {
          rejection = {
            message: `Tool requires ${approval} approval, which is not available in this invocation.`,
            retryableByModel: false
          };
        }
      }
      if (rejection || !tool) {
        const result = this.error(
          call,
          rejection?.message ?? "Tool is unavailable.",
          "invalid-tool-call",
          rejection?.retryableByModel ?? false
        );
        messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "rejected" });
        await append("tool/rejected", result as unknown as JsonValue);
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
      await append("tool/requested", { callId: call.callId, toolName: call.toolName });
      try {
        const parsed = tool.input.parse(call.parsedInput);
        const context = { invocationId, requestId, signal, deadline: this.clock.now() + TOOL_DEADLINE_MS, project };
        const domain = await tool.validate?.(parsed, context);
        if (signal.aborted) throw signal.reason;
        if (signal.aborted) {
          await this.settleCancelled([call], "cancelled", messages, trace, append, emit, invocationId);
          await this.settleCancelled(calls.slice(index + 1), "skipped", messages, trace, append, emit, invocationId);
          throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
        }
        if (domain && !domain.ok) {
          const result = this.error(call, domain.message, domain.code, domain.retryableByModel);
          messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "rejected" });
          await append("tool/rejected", result as unknown as JsonValue);
          emit({ type: "tool/completed", invocationId, callId: call.callId, toolName: call.toolName, outcome: "rejected" });
          continue;
        }
        const rawOutput = await tool.run(parsed, context);
        if (signal.aborted) throw signal.reason;
        const output = tool.output.parse(rawOutput);
        this.collectSourceVersions(output, sourceVersions);
        if (signal.aborted) {
          await this.settleCancelled([call], "cancelled", messages, trace, append, emit, invocationId);
          await this.settleCancelled(calls.slice(index + 1), "skipped", messages, trace, append, emit, invocationId);
          throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
        }
        const result: ToolResultMessage = {
          id: this.ids.next(), role: "tool", callId: call.callId, toolName: call.toolName, status: "ok",
          content: [{ type: "json", value: output as JsonValue }]
        };
        messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "ok" });
        await append("tool/completed", result as unknown as JsonValue);
        emit({ type: "tool/completed", invocationId, callId: call.callId, toolName: call.toolName, outcome: "ok" });
      } catch (cause) {
        if (signal.aborted) {
          if (trace.some((entry) => entry.callId === call.callId)) {
            throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
          }
          const result: ToolResultMessage = {
            id: this.ids.next(), role: "tool", callId: call.callId, toolName: call.toolName, status: "cancelled",
            content: [{ type: "json", value: { error: { code: "cancelled", message: "Tool call was cancelled" } } }]
          };
          messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "cancelled" });
          await append("tool/completed", result as unknown as JsonValue);
          emit({ type: "tool/completed", invocationId, callId: call.callId, toolName: call.toolName, outcome: "cancelled" });
          await this.settleCancelled(calls.slice(index + 1), "skipped", messages, trace, append, emit, invocationId);
          throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
        }
        const message = cause instanceof Error ? cause.message : "Tool execution failed";
        errors.push({ code: "tool", message });
        const result: ToolResultMessage = {
          id: this.ids.next(), role: "tool", callId: call.callId, toolName: call.toolName, status: "error",
          content: [{ type: "json", value: { error: { code: "tool-error", message } } }]
        };
        messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "error" });
        await append("tool/completed", result as unknown as JsonValue);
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

  private collectSourceVersions(output: unknown, destination: SourceVersion[]): void {
    for (const version of sourceVersionsFrom(output)) {
      if (!destination.some((item) => item.source === version.source && item.id === version.id && item.revision === version.revision)) {
        destination.push(version);
      }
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
        content: [{ type: "json", value: { error: { code: status, message: status === "cancelled" ? "Tool call was cancelled" : "Tool call was skipped after cancellation" } } }]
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

export function sourceVersionsFrom(output: unknown): SourceVersion[] {
  if (!output || typeof output !== "object" || !("sourceVersions" in output)) return [];
  const versions = (output as { sourceVersions?: unknown }).sourceVersions;
  if (!Array.isArray(versions)) return [];
  const result: SourceVersion[] = [];
  for (const version of versions) {
    if (!version || typeof version !== "object") continue;
    const candidate = version as Partial<SourceVersion>;
    if (typeof candidate.source !== "string" || typeof candidate.id !== "string" ||
        typeof candidate.revision !== "number" || !Number.isInteger(candidate.revision)) continue;
    if (!result.some((item) => item.source === candidate.source && item.id === candidate.id && item.revision === candidate.revision)) {
      result.push(candidate as SourceVersion);
    }
  }
  return result;
}
