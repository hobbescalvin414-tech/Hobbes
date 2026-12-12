import { randomUUID } from "node:crypto";
import type { JsonValue } from "../shared/json";
import { auditFields, compactAuditFields, toTraceEvent } from "./audit";
import { addVersions, InvocationEvidence } from "./runtimeEvidence";
import { compactionRequest, readSummary, taskPrompt, taskRequest } from "./providerRequest";
import { readProviderResponse } from "./providerResponse";
import { fitInitialManuscriptRequest } from "./manuscriptRequest";
import { ContextRecovery, ContextRecoveryError } from "./recovery";
import { MemoryContentReferenceStore, type RuntimeAuditEvent } from "./persistence";
import { RuntimeError } from "./runtimeError";
import { RuntimeToolExecutor, validateToolCall } from "./runtimeTools";
import { journalPayload } from "./modelHistory";
import type {
  CanonicalMessage,
  CanonicalRequest,
  ExecutionJournalEvent,
  ProviderUsage,
  RuntimeActivityEvent,
  RuntimeComponents,
  RuntimeDiagnosticError,
  RuntimeHandle,
  RuntimeOutcome,
  RuntimeToolTrace,
  SourceVersion,
  TaskProfile,
  ToolCallBlock,
  ToolResultMessage,
  ProjectContext
} from "./types";

const EXTREME_TRANSITION_FUSE = 10_000;

export { RuntimeError } from "./runtimeError";

export class AgentRuntime {
  private readonly ids: { next(): string };
  private readonly clock: { now(): number };
  private readonly contentStore;
  private readonly toolExecutor: RuntimeToolExecutor;

  constructor(private readonly components: RuntimeComponents) {
    this.ids = components.ids ?? { next: randomUUID };
    this.clock = components.clock ?? { now: Date.now };
    this.contentStore = components.contentReferenceStore ?? new MemoryContentReferenceStore();
    this.toolExecutor = new RuntimeToolExecutor(components, this.ids, this.clock);
  }

  start<Input, Result>(task: TaskProfile<Input, Result>, input: Input, project: ProjectContext): RuntimeHandle<Result> {
    const invocationId = this.ids.next();
    const controller = new AbortController();
    const listeners = new Set<(event: RuntimeActivityEvent) => void>();
    let closed = false;
    const emit = (event: RuntimeActivityEvent): void => {
      if (closed && event.type !== "invocation/completed") return;
      for (const listener of listeners) {
        try { listener(event); } catch { /* listener failures are isolated */ }
      }
      if (event.type === "invocation/completed") closed = true;
    };
    const result = Promise.resolve().then(() => this.run(task, input, project, invocationId, controller.signal, emit));
    return {
      invocationId,
      result,
      subscribe(listener) {
        if (closed) return () => undefined;
        listeners.add(listener);
        let subscribed = true;
        return () => {
          if (!subscribed) return;
          subscribed = false;
          listeners.delete(listener);
        };
      },
      cancel(reason) {
        if (!controller.signal.aborted) controller.abort(new RuntimeError("cancelled", reason ?? "Invocation cancelled"));
      }
    };
  }

  private async run<Input, Result>(
    task: TaskProfile<Input, Result>,
    input: Input,
    project: ProjectContext,
    invocationId: string,
    signal: AbortSignal,
    emit: (event: RuntimeActivityEvent) => void
  ): Promise<RuntimeOutcome<Result>> {
    const startedAtMs = this.clock.now();
    const turnPolicy = task.turns;
    const startedAt = new Date(startedAtMs).toISOString();
    const messages: CanonicalMessage[] = [];
    const usage: ProviderUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, providerRequests: 0 };
    let estimatedCostUsd: number | undefined;
    const account = (delta: ProviderUsage, cost?: number): void => {
      usage.inputTokens += delta.inputTokens;
      usage.outputTokens += delta.outputTokens;
      usage.totalTokens += delta.totalTokens;
      usage.providerRequests += delta.providerRequests;
      if (cost !== undefined) estimatedCostUsd = (estimatedCostUsd ?? 0) + cost;
    };
    const toolTrace: RuntimeToolTrace[] = [];
    const sourceVersions: SourceVersion[] = [];
    const errors: RuntimeDiagnosticError[] = [];
    const seenCallIds = new Set<string>();
    let sequence = 0;
    let transitions = 0;
    let modelTurns = 0;
    let toolTurns = 0;
    let requireTerminal = false;
    let terminalPreparationAttempts = 0;
    const auditableToolNames = new Set([
      task.primaryTerminal.name,
      ...this.components.tools.map((tool) => tool.name)
    ]);
    const append = async (
      type: string,
      payload: JsonValue,
      auditExtras: Partial<RuntimeAuditEvent> = {}
    ): Promise<void> => {
      const event: ExecutionJournalEvent = {
        eventId: this.ids.next(), invocationId, sequence: ++sequence, version: 1,
        occurredAt: new Date(this.clock.now()).toISOString(), type, payload: journalPayload(type, payload)
      };
      await this.components.executionJournal.append(event);
      if (this.components.auditLog || this.components.traceSink) {
        this.observe({
          eventId: `audit:${event.eventId}`,
          invocationId,
          sequence: event.sequence,
          projectId: project.projectId,
          taskId: task.id,
          taskVersion: task.version,
          provider: this.components.provider.id,
          model: this.components.provider.model,
          eventType: type,
          promptVersion: task.version,
          schemaVersion: `${task.input.version}/${task.primaryTerminal.input.version}`,
          occurredAt: event.occurredAt,
          ...auditFields(payload, auditableToolNames),
          ...compactAuditFields(auditExtras)
        });
      }
    };
    const evidence = new InvocationEvidence(invocationId, this.ids, this.components.tools, this.contentStore, append);
    const readResponse = (request: CanonicalRequest) => readProviderResponse(
      this.components.provider, this.ids, request, signal,
      (progress) => emit({ type: "provider/progress", invocationId, requestId: request.requestId, ...progress })
    );
    let finished = false;
    const finish = (status: "succeeded" | "cancelled" | "failed" | "emergency-stopped"): void => {
      if (finished) return;
      finished = true;
      emit({ type: "invocation/completed", invocationId, status });
    };

    emit({ type: "invocation/started", invocationId });
    try {
      if (!Number.isInteger(turnPolicy.maxToolTurns) || turnPolicy.maxToolTurns < 1
        || !Number.isInteger(turnPolicy.maxTerminalAttempts) || turnPolicy.maxTerminalAttempts < 1) {
        throw new RuntimeError("validation", "Task turn limits must be positive integers");
      }
      const capabilities = this.components.provider.capabilities(this.components.provider.model);
      if (capabilities.maxOutputTokens >= capabilities.contextWindow) {
        throw new RuntimeError("validation", "模型输出上限必须小于上下文窗口，并为输入保留容量");
      }
      const recovery = new ContextRecovery({
        countTokens: (request) => this.components.provider.countTokens(request),
        nextId: () => this.ids.next(),
        contextWindow: capabilities.contextWindow,
        outputReserve: capabilities.maxOutputTokens,
        compactContext: async (compaction) => {
          const requestId = this.ids.next();
          let usageAccounted = false;
          emit({ type: "context/compacting", invocationId });
          await append("context/compaction-requested", {
            requestId,
            removedMessageIds: [...compaction.manifest.removedMessageIds],
            previousSummaryMessageIds: [...compaction.manifest.previousSummaryMessageIds]
          });
          try {
            const summaryRequest = compactionRequest(compaction, requestId, this.components.provider.model, capabilities, this.ids);
            const summaryTokens = await this.components.provider.countTokens(summaryRequest);
            if (summaryTokens.inputTokens > capabilities.contextWindow - summaryRequest.maxOutputTokens) {
              throw new RuntimeError("context-exhausted", "完整旧历史超过压缩请求的模型容量；未发送超限请求，也未截断历史。");
            }
            const assembled = await readResponse(summaryRequest);
            this.components.provider.invalidateTokenCount?.(invocationId);
            account(assembled.usage, assembled.estimatedCostUsd);
            usageAccounted = true;
            const summary = readSummary(assembled.message);
            await append("context/compaction-completed", {
              requestId,
              removedMessageIds: [...compaction.manifest.removedMessageIds],
              summaryCharacters: [...summary].length
            });
            return { summary };
          } catch (cause) {
            this.components.provider.invalidateTokenCount?.(invocationId);
            if (!usageAccounted && cause instanceof RuntimeError && cause.providerUsage) {
              account(cause.providerUsage, cause.estimatedCostUsd);
            }
            await append("context/compaction-failed", {
              requestId,
              errorCode: cause instanceof RuntimeError ? cause.code : "context-compaction"
            });
            throw cause;
          }
        },
        beforeSemanticCompaction: (candidateMessages) => evidence.record(candidateMessages),
        shouldAbortCompactionFailure: (cause) => cause instanceof RuntimeError && cause.code === "cancelled",
        evidenceIds: (message) => evidence.idsFor(message),
        toolResultAuthority: (message) => evidence.toolResultAuthority(message)
      });
      const parsedInput = task.input.parse(input);
      messages.push({ id: this.ids.next(), role: "system", content: [{ type: "text", text: taskPrompt(task) }] });
      await append(
        "invocation/started",
        { taskId: task.id, taskVersion: task.version, projectId: project.projectId },
        { sourceRevision: project.currentDocumentRevision }
      );
      const contributors = new Map((this.components.contextContributors ?? []).map((item) => [item.id, item]));
      for (const contributorId of task.context.contributors) {
        const contributor = contributors.get(contributorId);
        if (!contributor) throw new RuntimeError("validation", `Context contributor is unavailable: ${contributorId}`);
        emit({ type: "context/preparing", invocationId, activityKey: contributor.activity?.key });
        const contributions = await contributor.contribute(parsedInput, project, {
          providerContextWindow: capabilities.contextWindow,
          reservedOutputTokens: capabilities.maxOutputTokens
        });
        for (const contribution of contributions) {
          messages.push({
            id: this.ids.next(),
            role: "user",
            content: [{
              type: "text",
              text: JSON.stringify({
                contextKind: contribution.kind,
                authority: contribution.authority,
                content: contribution.content,
                sourceVersions: contribution.sourceVersions ?? []
              })
            }]
          });
          addVersions(sourceVersions, contribution.sourceVersions ?? []);
          await append("context/added", {
            contributorId,
            kind: contribution.kind,
            authority: contribution.authority,
            sourceVersions: [...(contribution.sourceVersions ?? [])]
          });
        }
      }
      for (;;) {
        if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
        if (++transitions > EXTREME_TRANSITION_FUSE) throw new RuntimeError("emergency-stop", "Extreme runtime transition fuse reached");
        if (requireTerminal && terminalPreparationAttempts >= turnPolicy.maxTerminalAttempts) {
          throw new RuntimeError("provider-contract", "Model did not call the primary terminal action within the bounded repair attempts");
        }
        if (requireTerminal) terminalPreparationAttempts += 1;
        const requestId = this.ids.next();
        let request = taskRequest(task, this.components, { invocationId, requestId, messages }, requireTerminal);
        if (modelTurns === 0) {
          request = await fitInitialManuscriptRequest(
            request,
            project.currentDocumentId,
            (candidate) => this.components.provider.countTokens(candidate),
            capabilities.contextWindow - capabilities.maxOutputTokens
          );
          messages.splice(0, messages.length, ...request.messages);
        }
        const prepared = await recovery.prepare(request, true);
        request = prepared.request;
        messages.splice(0, messages.length, ...request.messages);
        for (const event of prepared.events) {
          if (event.type === "context/reduced" || event.type === "context/externalized") {
            emit({ type: "context/reducing", invocationId });
          }
          await append(event.type, event as unknown as JsonValue);
        }
        await append("context/accounted", {
          currentTokens: recovery.ledger.context.currentTokens,
          peakTokens: recovery.ledger.context.peakTokens,
          reducedTokens: recovery.ledger.context.reducedTokens,
          compactions: recovery.ledger.context.compactions,
          ...(recovery.ledger.context.measurementSource
            ? { measurementSource: recovery.ledger.context.measurementSource }
            : {})
        });
        await evidence.record(request.messages);
        await append("provider/requested", request as unknown as JsonValue);
        emit({ type: "provider/requested", invocationId, requestId });
        const assembled = await readResponse(request);
        modelTurns += 1;
        account(assembled.usage, assembled.estimatedCostUsd);
        const calls = assembled.message.content
          .filter((block): block is ToolCallBlock => block.type === "tool_call")
          .sort((left, right) => (left.providerIndex ?? Number.MAX_SAFE_INTEGER) - (right.providerIndex ?? Number.MAX_SAFE_INTEGER));
        for (const call of calls) {
          if (seenCallIds.has(call.callId!)) {
            throw new RuntimeError("provider-contract", `Provider reused tool call ID ${call.callId}`);
          }
        }
        for (const call of calls) seenCallIds.add(call.callId!);
        messages.push(assembled.message);
        await append("assistant/completed", assembled.message as unknown as JsonValue);

        if (calls.length === 0) {
          messages.push(this.terminalPreparation(task.primaryTerminal.name));
          requireTerminal = turnPolicy.proseResponse === "finalize";
          emit({ type: "protocol/repairing", invocationId, category: "missing-tool-call" });
          continue;
        }
        const terminalCalls = calls.filter((call) => call.toolName === task.primaryTerminal.name);
        if (terminalCalls.length > 0) {
          if (calls.length !== 1 || terminalCalls.length !== 1) {
            await this.toolExecutor.reject(calls, "主要结束工具必须单独调用。", messages, toolTrace, append, emit, invocationId);
            if (!requireTerminal) {
              terminalPreparationAttempts += 1;
              messages.push(this.terminalPreparation(task.primaryTerminal.name));
              requireTerminal = true;
            }
            emit({ type: "protocol/repairing", invocationId, category: "mixed-terminal" });
            continue;
          }
          const call = terminalCalls[0];
          const invalid = validateToolCall(call, task.primaryTerminal.input);
          if (invalid) {
            messages.push(this.toolExecutor.error(call, invalid));
            await append("tool/rejected", messages.at(-1) as unknown as JsonValue);
            toolTrace.push({ callId: call.callId!, toolName: call.toolName!, outcome: "rejected" });
            if (!requireTerminal) {
              terminalPreparationAttempts += 1;
              messages.push(this.terminalPreparation(task.primaryTerminal.name));
              requireTerminal = true;
            }
            emit({ type: "protocol/repairing", invocationId, category: "invalid-terminal" });
            continue;
          }
          emit({ type: "terminal/preparing", invocationId, terminalName: task.primaryTerminal.name });
          const value = task.primaryTerminal.input.parse(call.parsedInput);
          const terminalResult: ToolResultMessage = {
            id: this.ids.next(), role: "tool", callId: call.callId!, toolName: call.toolName!, status: "ok",
            content: [{ type: "json", value: { accepted: true } }]
          };
          messages.push(terminalResult);
          toolTrace.push({ callId: call.callId!, toolName: call.toolName!, outcome: "ok" });
          await append("tool/completed", terminalResult as unknown as JsonValue);
          await append("terminal/proposed", { callId: call.callId!, terminalName: call.toolName! });
          if (signal.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
          }
          await append("invocation/completed", { status: "succeeded" }, {
            durationMs: this.clock.now() - startedAtMs,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens,
            estimatedCostUsd,
            compactionCount: recovery.ledger.context.compactions
          });
          finish("succeeded");
          return {
            value,
            diagnostics: {
              invocationId,
              provider: this.components.provider.id,
              model: this.components.provider.model,
              usage,
              estimatedCostUsd,
              startedAt,
              finishedAt: new Date(this.clock.now()).toISOString(),
              toolTrace,
              errors,
              internalEvidence: evidence.records,
              sourceVersions
            }
          };
        }
        if (requireTerminal) {
          await this.toolExecutor.reject(calls, "收尾阶段只能调用主要结束工具。", messages, toolTrace, append, emit, invocationId);
          emit({ type: "protocol/repairing", invocationId, category: "missing-terminal" });
          continue;
        }
        await this.toolExecutor.execute(task, calls, project, invocationId, requestId, signal, messages, toolTrace, errors, sourceVersions, append, emit);
        toolTurns += 1;
        if (toolTurns >= turnPolicy.maxToolTurns) {
          messages.push(this.terminalPreparation(task.primaryTerminal.name));
          requireTerminal = true;
          emit({ type: "protocol/repairing", invocationId, category: "terminal-preparation-threshold" });
        }
      }
    } catch (cause) {
      const error = cause instanceof RuntimeError
        ? cause
        : cause instanceof ContextRecoveryError
          ? new RuntimeError(cause.code, cause.message)
          : new RuntimeError("provider-contract", cause instanceof Error ? cause.message : "Runtime failure");
      if (error.providerUsage) account(error.providerUsage, error.estimatedCostUsd);
      error.withProviderDiagnostics(usage, estimatedCostUsd);
      const status = error.code === "cancelled" ? "cancelled" : error.code === "emergency-stop" ? "emergency-stopped" : "failed";
      try {
        const errorCode = error.code === "deadline" && error.deadlinePhase
          ? `${error.code}/${error.deadlinePhase}`
          : error.code;
        await append("invocation/completed", { status, code: errorCode }, {
          durationMs: this.clock.now() - startedAtMs,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens,
          estimatedCostUsd
        });
      } catch {
        // A failed journal must not prevent the application from observing terminal state.
      }
      finish(status);
      throw error;
    }
  }

  private observe(event: RuntimeAuditEvent): void {
    if (this.components.auditLog) {
      try {
        void Promise.resolve(this.components.auditLog.appendAudit(event)).catch(() => undefined);
      } catch {
        // Durable audit is best-effort and cannot change task authority or progression.
      }
    }
    if (this.components.traceSink) {
      try {
        void Promise.resolve(this.components.traceSink.publish(toTraceEvent(event))).catch(() => undefined);
      } catch {
        // Trace is observational and cannot change task authority or progression.
      }
    }
  }

  private terminalPreparation(terminalName: string): CanonicalMessage {
    const text = `停止探索。不要继续读取、搜索或返回文字回答。下一轮只使用已有信息，并单独调用 ${terminalName}。必须调用这个工具才能完成任务。`;
    return { id: this.ids.next(), role: "user", content: [{ type: "text", text }] };
  }
}
