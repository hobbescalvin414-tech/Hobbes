import { randomUUID } from "node:crypto";
import type { JsonValue } from "../shared/json";
import { createJournalWriter } from "./journal";
import { MemoryEvidence } from "./memoryEvidence";
import { manageContext, organizeContext } from "./contextFolding";
import { contextTool } from "./contextTool";
import { ContextWorkspace } from "./contextWorkspace";
import { addVersions, InvocationEvidence } from "./runtimeEvidence";
import { compactionRequest, readSummary, taskPrompt, taskRequest } from "./providerRequest";
import { readProviderResponse } from "./providerResponse";
import { addTokens, createCostAccumulator, createUsageAccumulator } from "./usage";
import { fitInitialManuscriptRequest } from "./manuscriptRequest";
import { ContextRecovery, ContextRecoveryError } from "./recovery";
import { MemoryContentReferenceStore } from "./persistence";
import { RuntimeError } from "./runtimeError";
import { RuntimeToolExecutor, validateToolCall } from "./runtimeTools";
import type {
  CanonicalMessage,
  CanonicalRequest,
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
    if (task.localTools?.length) {
      const { localTools, ...profile } = task;
      const tools = [...this.components.tools, ...localTools];
      if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error("Duplicate task tool");
      return new AgentRuntime({ ...this.components, tools }).start(profile, input, project);
    }
    const invocationId = this.ids.next();
    const controller = new AbortController();
    const listeners = new Set<(event: RuntimeActivityEvent) => void>();
    let closed = false;
    const emit = (event: RuntimeActivityEvent): void => {
      if (closed) return;
      if (event.type === "invocation/completed") closed = true;
      for (const listener of listeners) {
        try { listener(event); } catch { /* listener failures are isolated */ }
      }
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
    let retryCount = 0;
    const toolTrace: RuntimeToolTrace[] = [];
    const sourceVersions: SourceVersion[] = [];
    const errors: RuntimeDiagnosticError[] = [];
    const seenCallIds = new Set<string>();
    let transitions = 0;
    let modelTurns = 0;
    let toolTurns = 0;
    let requireTerminal = false;
    let terminalPreparationAttempts = 0;
    const append = createJournalWriter(this.components, task, {
      invocationId, projectId: project.projectId, ids: this.ids, clock: this.clock
    });
    const evidence = new InvocationEvidence(invocationId, this.ids, this.components.tools, this.contentStore, append);
    const memoryEvidence = project.snapshot?.project.id === project.projectId && task.tools.some(grant => grant.toolName === "read_memory_file")
      ? new MemoryEvidence(project.snapshot) : undefined;
    const readResponse = async (request: CanonicalRequest, requestKind: "task" | "finalize" | "compaction" | "folding", estimatedInput: number) => {
      const started = this.clock.now();
      const tokens = createUsageAccumulator();
      const cost = createCostAccumulator();
      let firstContentMs: number | undefined;
      let firstAnswerMs: number | undefined;
      let response: Extract<CanonicalMessage, { role: "assistant" }> | undefined;
      let code: string | undefined;
      try {
        response = await readProviderResponse(
          this.components.provider, this.ids, request, signal, tokens, cost,
          (progress) => {
            if (progress.phase === "responding" || progress.phase === "reasoning") firstContentMs ??= this.clock.now() - started;
            if (progress.phase === "responding") firstAnswerMs ??= this.clock.now() - started;
            emit({ type: "provider/progress", invocationId, requestId: request.requestId, ...progress });
          }
        );
        return response;
      } catch (cause) {
        code = cause instanceof RuntimeError ? cause.code : "provider-contract";
        throw cause;
      } finally {
        // Adapters may report final usage while closing a cancelled or failed stream.
        const delta = tokens.snapshot();
        const usd = cost.snapshotUsd();
        const retries = Math.max(0, delta.providerRequests - 1);
        addTokens(usage, delta);
        usage.providerRequests += delta.providerRequests;
        retryCount += retries;
        if (usd !== undefined) estimatedCostUsd = (estimatedCostUsd ?? 0) + usd;
        const status = code === "cancelled" ? "cancelled" : code ? "failed" : "succeeded";
        const metrics = {
          requestKind, durationMs: this.clock.now() - started, firstContentMs,
          ...(tokens.reported ? delta : { providerRequests: delta.providerRequests }),
          retryCount: retries, estimatedCostUsd: usd, errorCode: code, tokenLength: estimatedInput
        };
        await append("provider/completed", {
          ...metrics, requestId: request.requestId, status, firstAnswerMs,
          turn: modelTurns + 1, messageCount: request.messages.length, maxOutputTokens: request.maxOutputTokens,
          finishReason: response?.stop, toolCalls: response?.content.filter(block => block.type === "tool_call").map(call => call.toolName)
        } as JsonValue, metrics);
      }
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
      const capacity = capabilities.contextWindow - capabilities.maxOutputTokens;
      let workspace: ContextWorkspace | undefined;
      const recovery = new ContextRecovery({
        isRetainedBody: message => workspace?.isRetainedBody(message) ?? false,
        recoveryIndex: removed => workspace?.recoveryIndex(removed),
        countTokens: (request) => this.components.provider.countTokens(request),
        nextId: () => this.ids.next(),
        contextWindow: capabilities.contextWindow,
        outputReserve: capabilities.maxOutputTokens,
        compactContext: async (compaction) => {
          const requestId = this.ids.next();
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
            const response = await readResponse(summaryRequest, "compaction", summaryTokens.inputTokens);
            this.components.provider.invalidateTokenCount?.(invocationId);
            const summary = readSummary(response);
            await append("context/compaction-completed", {
              requestId,
              removedMessageIds: [...compaction.manifest.removedMessageIds],
              summaryCharacters: [...summary].length
            });
            return { summary };
          } catch (cause) {
            this.components.provider.invalidateTokenCount?.(invocationId);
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
          if (contribution.kind === "story-info") memoryEvidence?.includeStory();
          await append("context/added", {
            contributorId,
            kind: contribution.kind,
            authority: contribution.authority,
            sourceVersions: [...(contribution.sourceVersions ?? [])]
          });
        }
      }
      for (const item of task.localContext ?? []) {
        const message = { id: this.ids.next(), role: "user" as const, content: [{
          type: "text" as const, text: JSON.stringify({ ...item, contextKind: item.kind })
        }] };
        if (item.authority === "author-profile") {
          const candidate = taskRequest(task, this.components, { invocationId, requestId: message.id, messages: [...messages, message] }, false);
          if ((await this.components.provider.countTokens(candidate)).inputTokens > capacity) continue;
        }
        messages.push(message);
        addVersions(sourceVersions, item.sourceVersions ?? []);
      }
      if (this.components.contextMode === "folding" && task.tools.length) {
        workspace = new ContextWorkspace(() => this.ids.next(), messages.length);
      }
      for (;;) {
        if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
        if (++transitions > EXTREME_TRANSITION_FUSE) throw new RuntimeError("emergency-stop", "Extreme runtime transition fuse reached");
        if (requireTerminal && terminalPreparationAttempts >= turnPolicy.maxTerminalAttempts) {
          throw new RuntimeError("provider-contract", "Model did not call the primary terminal action within the bounded repair attempts");
        }
        if (requireTerminal) terminalPreparationAttempts += 1;
        const requestId = this.ids.next();
        if (workspace) messages.splice(0, messages.length, ...workspace.reuse(messages));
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
        const prepared = await recovery.prepare(request, true).catch(async cause => {
          signal.throwIfAborted();
          if (!workspace || !(cause instanceof ContextRecoveryError)
            || (cause.code !== "context-exhausted" && cause.code !== "compaction-circuit-open")) throw cause;
          const plan = workspace.parkDelivered(request.messages);
          if (!plan) throw cause;
          const parked = { ...request, messages: plan.messages };
          if ((await this.components.provider.countTokens(parked)).inputTokens > capacity) throw cause;
          // Check capacity without starting a second semantic compaction in the same turn.
          const safe = await recovery.prepare(parked, false);
          await append("context/parked", { requestId, materials: plan.output });
          plan.commit();
          return safe;
        });
        request = prepared.request;
        if (prepared.compacted && workspace) {
          workspace.afterCompaction(request.messages);
          request = { ...request, messages: workspace.reuse(request.messages) };
          if (await recovery.measure(request) > capacity) {
            throw new RuntimeError("context-exhausted", "恢复已读原文后空间不足，请缩小范围。");
          }
        }
        messages.splice(0, messages.length, ...request.messages);
        for (const event of prepared.events) {
          if (event.type === "context/reduced" || event.type === "context/externalized") {
            emit({ type: "context/reducing", invocationId });
          }
          await append(event.type, event as unknown as JsonValue);
        }
        await append("context/accounted", {
          requestId,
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
        const response = await readResponse(request, requireTerminal ? "finalize" : "task", recovery.ledger.context.currentTokens);
        memoryEvidence?.observe(request.messages);
        task.onDelivered?.(request.messages);
        workspace?.delivered(request.messages);
        modelTurns += 1;
        const calls = response.content
          .filter((block): block is ToolCallBlock => block.type === "tool_call")
          .sort((left, right) => (left.providerIndex ?? Number.MAX_SAFE_INTEGER) - (right.providerIndex ?? Number.MAX_SAFE_INTEGER));
        for (const call of calls) {
          if (seenCallIds.has(call.callId!)) {
            throw new RuntimeError("provider-contract", `Provider reused tool call ID ${call.callId}`);
          }
        }
        for (const call of calls) seenCallIds.add(call.callId!);
        const oldLength = messages.length;
        messages.push(response);
        await append("assistant/completed", response as unknown as JsonValue);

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
          const paths: string[] = [];
          const invalid = validateToolCall(call, task.primaryTerminal.input, paths);
          if (invalid) {
            messages.push(this.toolExecutor.error(call, invalid));
            await append("tool/rejected", messages.at(-1) as unknown as JsonValue, {requestId},
              {paths,reason:call.parseError ? "parse" : "terminal-schema"});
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
            ...usage, retryCount,
            estimatedCostUsd,
            compactionCount: recovery.ledger.context.compactions
          });
          emit({ type: "invocation/completed", invocationId, status: "succeeded" });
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
        if (workspace && calls.some(call => call.toolName === contextTool.name)) {
          if (calls.length !== 1) {
            await this.toolExecutor.reject(calls, "请单独调用 manage_context，将多项操作放在 operations 中。",
              messages, toolTrace, append, emit, invocationId);
          } else {
            const call = calls[0];
            const identity = { callId: call.callId!, toolName: contextTool.name };
            await append("tool/requested", { ...identity, requestId });
            emit({ type: "tool/requested", invocationId, ...identity });
            let result: ToolResultMessage;
            try {
              const managed = await manageContext(workspace, { ...request, messages: messages.slice(0, oldLength) },
                response, call, this.components.provider, capacity, this.ids.next(), signal);
              messages.splice(0, oldLength, ...managed.history);
              result = managed.result;
            } catch (cause) {
              signal.throwIfAborted();
              result = this.toolExecutor.error(call, cause instanceof Error ? cause.message : "整理失败，已保留原上下文。");
            }
            messages.push(result);
            toolTrace.push({ ...identity, outcome: result.status });
            await append(result.status === "ok" ? "tool/completed" : "tool/rejected", result as unknown as JsonValue);
            emit({ type: "tool/completed", invocationId, ...identity, outcome: result.status });
          }
        } else {
          await this.toolExecutor.execute(task, calls, project, invocationId, requestId, signal, messages, toolTrace, errors, sourceVersions, append, emit, memoryEvidence);
          if (workspace) {
            const eligible = workspace.activeIds;
            for (const [index, call] of calls.entries()) {
              const offset = oldLength + index + 1;
              const result = messages[offset];
              if (result?.role !== "tool" || result.callId !== call.callId) {
                throw new RuntimeError("provider-contract", "工具调用与结果不匹配。");
              }
              messages[offset] = workspace.register(call, result, result.status === "ok" ? evidence.toolResultAuthority(result) : "ai-inference");
            }
            const organized = await organizeContext(workspace, { ...request, messages: workspace.reuse(messages) }, oldLength, eligible,
              this.components.provider, capacity, () => this.ids.next(), signal, append, (plan, tokens) => {
                emit({ type: "context/compacting", invocationId });
                return readResponse(plan, "folding", tokens);
              });
            if (organized !== messages) messages.splice(0, messages.length, ...organized);
          }
        }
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
      error.withProviderDiagnostics(usage, estimatedCostUsd);
      const status = error.code === "cancelled" ? "cancelled" : error.code === "emergency-stop" ? "emergency-stopped" : "failed";
      try {
        const errorCode = error.code === "deadline" && error.deadlinePhase
          ? `${error.code}/${error.deadlinePhase}`
          : error.code;
        await append("invocation/completed", { status, code: errorCode }, {
          durationMs: this.clock.now() - startedAtMs,
          ...usage, retryCount,
          estimatedCostUsd
        });
      } catch {
        // A failed journal must not prevent the application from observing terminal state.
      }
      emit({ type: "invocation/completed", invocationId, status });
      throw error;
    }
  }

  private terminalPreparation(terminalName: string): CanonicalMessage {
    const text = `停止探索。不要继续读取、搜索或返回文字回答。下一轮只使用已有信息，并单独调用 ${terminalName}。必须调用这个工具才能完成任务。`;
    return { id: this.ids.next(), role: "user", content: [{ type: "text", text }] };
  }
}
