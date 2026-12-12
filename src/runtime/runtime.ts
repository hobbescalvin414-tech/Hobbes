import { createHash, randomUUID } from "node:crypto";
import type { JsonValue } from "../shared/json";
import { auditFields, compactAuditFields, toTraceEvent } from "./audit";
import type { SemanticCompactionInput } from "./contextCompaction";
import { fitInitialManuscriptRequest } from "./manuscriptRequest";
import { ContextRecovery, ContextRecoveryError } from "./recovery";
import { MemoryContentReferenceStore, type RuntimeAuditEvent } from "./persistence";
import { RuntimeError } from "./runtimeError";
import { RuntimeToolExecutor, sourceVersionsFrom, validateToolCall } from "./runtimeTools";
import { createCostAccumulator, createUsageAccumulator } from "./usage";
import { journalPayload, withoutPrivateContinuation } from "./modelHistory";
import type {
  AssistantContentBlock,
  CanonicalMessage,
  CanonicalRequest,
  ExecutionJournalEvent,
  ProviderEvent,
  ProviderCapabilities,
  ProviderFinishReason,
  ProviderProgress,
  ProviderUsage,
  RuntimeActivityEvent,
  RuntimeComponents,
  RuntimeDiagnosticError,
  RuntimeHandle,
  RuntimeOutcome,
  RuntimeToolTrace,
  EvidenceRecord,
  SourceVersion,
  TaskProfile,
  ToolCallBlock,
  ToolDefinition,
  ToolResultMessage,
  ProjectContext,
  UsageAccumulator,
  CostAccumulator
} from "./types";

const EXTREME_TRANSITION_FUSE = 10_000;

export { RuntimeError } from "./runtimeError";

type AssembledResponse = {
  message: Extract<CanonicalMessage, { role: "assistant" }>;
  usage: ProviderUsage;
  estimatedCostUsd?: number;
};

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
    let estimatedCostUsd = 0;
    let hasEstimatedCost = false;
    const toolTrace: RuntimeToolTrace[] = [];
    const sourceVersions: SourceVersion[] = [];
    const internalEvidence: EvidenceRecord[] = [];
    const evidencedMessages = new Set<string>();
    const evidenceIdsByMessage = new Map<string, string[]>();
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
            const summaryRequest = this.compactionRequest(compaction, requestId, this.components.provider.model, capabilities);
            const summaryTokens = await this.components.provider.countTokens(summaryRequest);
            if (summaryTokens.inputTokens > capabilities.contextWindow - summaryRequest.maxOutputTokens) {
              throw new RuntimeError("context-exhausted", "完整旧历史超过压缩请求的模型容量；未发送超限请求，也未截断历史。");
            }
            const assembled = await this.assemble(
              summaryRequest,
              signal,
              (progress) => emit({ type: "provider/progress", invocationId, requestId, ...progress })
            );
            this.components.provider.invalidateTokenCount?.(invocationId);
            usage.inputTokens += assembled.usage.inputTokens;
            usage.outputTokens += assembled.usage.outputTokens;
            usage.totalTokens += assembled.usage.totalTokens;
            usage.providerRequests += assembled.usage.providerRequests;
            usageAccounted = true;
            if (assembled.estimatedCostUsd !== undefined) {
              estimatedCostUsd += assembled.estimatedCostUsd;
              hasEstimatedCost = true;
            }
            const calls = assembled.message.content.filter((block): block is ToolCallBlock => block.type === "tool_call");
            const prose = assembled.message.content.some((block) => block.type === "text" && block.text.trim().length > 0);
            if (prose || calls.length !== 1 || calls[0].toolName !== "return_context_summary") {
              throw new RuntimeError("provider-contract", "上下文压缩必须且只能调用 return_context_summary");
            }
            const value = calls[0].parsedInput;
            if (!value || typeof value !== "object" || Array.isArray(value)
              || typeof (value as { summary?: unknown }).summary !== "string"
              || !(value as { summary: string }).summary.trim()
              || [...(value as { summary: string }).summary].length > 32_000
              || Object.keys(value).some((key) => key !== "summary")) {
              throw new RuntimeError("provider-contract", "上下文压缩返回了无效摘要");
            }
            await append("context/compaction-completed", {
              requestId,
              removedMessageIds: [...compaction.manifest.removedMessageIds],
              summaryCharacters: [...(value as { summary: string }).summary].length
            });
            return { summary: (value as { summary: string }).summary };
          } catch (cause) {
            this.components.provider.invalidateTokenCount?.(invocationId);
            if (!usageAccounted && cause instanceof RuntimeError && cause.providerUsage) {
              usage.inputTokens += cause.providerUsage.inputTokens;
              usage.outputTokens += cause.providerUsage.outputTokens;
              usage.totalTokens += cause.providerUsage.totalTokens;
              usage.providerRequests += cause.providerUsage.providerRequests;
              if (cause.estimatedCostUsd !== undefined) {
                estimatedCostUsd += cause.estimatedCostUsd;
                hasEstimatedCost = true;
              }
            }
            await append("context/compaction-failed", {
              requestId,
              errorCode: cause instanceof RuntimeError ? cause.code : "context-compaction"
            });
            throw cause;
          }
        },
        beforeSemanticCompaction: async (candidateMessages) => {
          await this.issueRequestEvidence(
            candidateMessages,
            invocationId,
            internalEvidence,
            evidencedMessages,
            evidenceIdsByMessage,
            append
          );
        },
        shouldAbortCompactionFailure: (cause) => cause instanceof RuntimeError && cause.code === "cancelled",
        evidenceIds: (message) => evidenceIdsByMessage.get(message.id) ?? [],
        toolResultAuthority: (message) => this.toolResultAuthority(message)
      });
      const parsedInput = task.input.parse(input);
      messages.push({ id: this.ids.next(), role: "system", content: [{ type: "text", text: this.prompt(task) }] });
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
          for (const version of contribution.sourceVersions ?? []) {
            if (!sourceVersions.some((item) => item.source === version.source && item.id === version.id && item.revision === version.revision)) {
              sourceVersions.push(version);
            }
          }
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
        let request = this.request(task, invocationId, requestId, messages, requireTerminal);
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
        await this.issueRequestEvidence(request.messages, invocationId, internalEvidence, evidencedMessages, evidenceIdsByMessage, append);
        await append("provider/requested", request as unknown as JsonValue);
        emit({ type: "provider/requested", invocationId, requestId });
        const assembled = await this.assemble(request, signal, (progress) => {
          emit({ type: "provider/progress", invocationId, requestId, ...progress });
        });
        modelTurns += 1;
        usage.inputTokens += assembled.usage.inputTokens;
        usage.outputTokens += assembled.usage.outputTokens;
        usage.totalTokens += assembled.usage.totalTokens;
        usage.providerRequests += assembled.usage.providerRequests;
        if (assembled.estimatedCostUsd !== undefined) {
          estimatedCostUsd += assembled.estimatedCostUsd;
          hasEstimatedCost = true;
        }
        const responseCalls = assembled.message.content
          .filter((block): block is ToolCallBlock => block.type === "tool_call")
          .sort((left, right) => (left.providerIndex ?? Number.MAX_SAFE_INTEGER) - (right.providerIndex ?? Number.MAX_SAFE_INTEGER));
        for (const call of responseCalls) {
          if (seenCallIds.has(call.callId!)) {
            throw new RuntimeError("provider-contract", `Provider reused tool call ID ${call.callId}`);
          }
        }
        for (const call of responseCalls) seenCallIds.add(call.callId!);
        messages.push(assembled.message);
        await append("assistant/completed", assembled.message as unknown as JsonValue);

        const calls = responseCalls;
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
            estimatedCostUsd: hasEstimatedCost ? estimatedCostUsd : undefined,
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
              estimatedCostUsd: hasEstimatedCost ? estimatedCostUsd : undefined,
              startedAt,
              finishedAt: new Date(this.clock.now()).toISOString(),
              toolTrace,
              errors,
              internalEvidence,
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
      const failedUsage = error.providerUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0, providerRequests: 0 };
      const failedCost = error.estimatedCostUsd;
      error.withProviderDiagnostics({
        inputTokens: usage.inputTokens + failedUsage.inputTokens,
        outputTokens: usage.outputTokens + failedUsage.outputTokens,
        totalTokens: usage.totalTokens + failedUsage.totalTokens,
        providerRequests: usage.providerRequests + failedUsage.providerRequests
      }, hasEstimatedCost || failedCost !== undefined ? estimatedCostUsd + (failedCost ?? 0) : undefined);
      const status = error.code === "cancelled" ? "cancelled" : error.code === "emergency-stop" ? "emergency-stopped" : "failed";
      try {
        const errorCode = error.code === "deadline" && error.deadlinePhase
          ? `${error.code}/${error.deadlinePhase}`
          : error.code;
        await append("invocation/completed", { status, code: errorCode }, {
          durationMs: this.clock.now() - startedAtMs,
          inputTokens: error.providerUsage?.inputTokens ?? 0,
          outputTokens: error.providerUsage?.outputTokens ?? 0,
          totalTokens: error.providerUsage?.totalTokens ?? 0,
          estimatedCostUsd: error.estimatedCostUsd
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

  private async issueEvidence(
    invocationId: string,
    sourceKind: string,
    revisions: readonly SourceVersion[],
    authority: EvidenceRecord["authority"],
    content: unknown,
    append: (type: string, payload: JsonValue, auditExtras?: Partial<RuntimeAuditEvent>) => Promise<void>
  ): Promise<EvidenceRecord> {
    const serialized = JSON.stringify(content);
    const contentRef = await this.contentStore.writeContent(invocationId, serialized, {
      mediaType: "application/json",
      storageClass: "ephemeral"
    });
    const evidence: EvidenceRecord = {
      id: this.ids.next(),
      invocationId,
      source: { kind: sourceKind, id: revisions[0]?.id ?? sourceKind },
      revisions: [...revisions],
      authority,
      visibility: "model-visible",
      contentRef,
      contentHash: createHash("sha256").update(serialized).digest("hex")
    };
    await append("evidence/issued", {
      evidenceId: evidence.id,
      source: evidence.source,
      revisions: [...evidence.revisions],
      authority: evidence.authority,
      visibility: evidence.visibility,
      contentRef: evidence.contentRef,
      contentHash: evidence.contentHash
    }, {
      contentHash: evidence.contentHash,
      byteLength: evidence.contentRef.byteLength,
      tokenLength: Math.ceil([...serialized].length / 3),
      sourceRevision: evidence.revisions[0]?.revision
    });
    return evidence;
  }

  private async issueRequestEvidence(
    messages: readonly CanonicalMessage[],
    invocationId: string,
    destination: EvidenceRecord[],
    seen: Set<string>,
    evidenceIdsByMessage: Map<string, string[]>,
    append: (type: string, payload: JsonValue, auditExtras?: Partial<RuntimeAuditEvent>) => Promise<void>
  ): Promise<void> {
    for (const message of messages) {
      const descriptor = this.evidenceDescriptor(message);
      if (!descriptor) continue;
      const serialized = JSON.stringify(message.content);
      const key = `${message.id}:${createHash("sha256").update(serialized).digest("hex")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const evidence = await this.issueEvidence(
        invocationId,
        descriptor.kind,
        descriptor.revisions,
        descriptor.authority,
        message.content,
        append
      );
      destination.push(evidence);
      const ids = evidenceIdsByMessage.get(message.id) ?? [];
      ids.push(evidence.id);
      evidenceIdsByMessage.set(message.id, ids);
    }
  }

  private evidenceDescriptor(message: CanonicalMessage): {
    kind: string;
    revisions: readonly SourceVersion[];
    authority: EvidenceRecord["authority"];
  } | undefined {
    if (message.role === "tool" && message.status === "ok") {
      const revisions = this.sourceVersionsFromToolMessage(message);
      return { kind: `tool:${message.toolName}`, revisions, authority: this.toolResultAuthority(message) };
    }
    if (message.role === "context-summary") {
      return { kind: "runtime-context-summary", revisions: [], authority: "ai-inference" };
    }
    if (message.role !== "user") return undefined;
    for (const block of message.content) {
      try {
        const value = JSON.parse(block.text) as Record<string, unknown>;
        if (typeof value.contextKind !== "string" || typeof value.authority !== "string") continue;
        const revisions = Array.isArray(value.sourceVersions)
          ? value.sourceVersions.filter((item): item is SourceVersion =>
              !!item && typeof item === "object" &&
              typeof (item as SourceVersion).source === "string" &&
              typeof (item as SourceVersion).id === "string" &&
              Number.isInteger((item as SourceVersion).revision))
          : [];
        return {
          kind: value.contextKind,
          revisions,
          authority: value.authority as EvidenceRecord["authority"]
        };
      } catch {
        continue;
      }
    }
    return undefined;
  }

  private toolResultAuthority(message: ToolResultMessage): EvidenceRecord["authority"] {
    const tool = this.components.tools.find((candidate) => candidate.name === message.toolName);
    const output = message.content.find((block) => block.type === "json")?.value;
    return tool?.evidenceAuthority && output !== undefined
      ? tool.evidenceAuthority(output)
      : "ai-inference";
  }

  private sourceVersionsFromToolMessage(message: ToolResultMessage): SourceVersion[] {
    for (const block of message.content) {
      if (block.type !== "json") continue;
      const value = block.value;
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const direct = sourceVersionsFrom(value);
      if (direct.length > 0) return direct;
      const nested = value.sourceVersions;
      if (Array.isArray(nested)) return sourceVersionsFrom({ sourceVersions: nested });
    }
    return [];
  }

  private prompt<Input, Result>(task: TaskProfile<Input, Result>): string {
    return [
      task.objective,
      ...task.instructions.map((section) => section.text),
      ...(task.tools.length ? ["不要仅为满足协议而调用无关工具。"] : []),
      `只能通过调用 ${task.primaryTerminal.name} 完成任务，并且必须单独调用这个主要结束工具。结果准备好后直接调用它，不要另行返回文字回答。`
    ].join("\n\n");
  }

  private request<Input, Result>(
    task: TaskProfile<Input, Result>,
    invocationId: string,
    requestId: string,
    messages: readonly CanonicalMessage[],
    requireTerminal = false
  ): CanonicalRequest {
    const capabilities = this.components.provider.capabilities(this.components.provider.model);
    this.assertProviderRequirements(task.providerRequirements, capabilities);
    const granted = new Set(task.tools.map((grant) => grant.toolName));
    const tools = requireTerminal
      ? []
      : this.components.tools.filter((tool) => granted.has(tool.name)).map((tool) => this.providerTool(tool));
    return {
      invocationId,
      requestId,
      model: this.components.provider.model,
      messages,
      tools,
      primaryTerminal: {
        name: task.primaryTerminal.name,
        description: task.primaryTerminal.description,
        inputSchema: task.primaryTerminal.input.jsonSchema()
      },
      toolChoice: requireTerminal ? { specific: task.primaryTerminal.name } : "required",
      maxOutputTokens: capabilities.maxOutputTokens
    };
  }

  private assertProviderRequirements(requirements: readonly string[], capabilities: ProviderCapabilities): void {
    for (const requirement of requirements) {
      const met = requirement === "native-tools" ? capabilities.nativeTools
        : requirement === "parallel-tool-calls" ? capabilities.parallelToolCalls
          : requirement === "mixed-text-and-tool-blocks" ? capabilities.mixedTextAndToolBlocks
            : requirement === "streaming-tool-arguments" ? capabilities.streamingToolArguments
              : requirement === "reasoning-blocks" ? capabilities.reasoningBlocks
                : requirement === "required-tool-choice"
                  ? capabilities.toolChoice.has("required") || capabilities.toolChoiceFallback?.required === "auto"
                  : false;
      if (!met) throw new RuntimeError("validation", `Provider capability requirement is not met: ${requirement}`);
    }
  }

  private providerTool(tool: ToolDefinition<unknown, unknown>) {
    return { name: tool.name, description: tool.description, inputSchema: tool.input.jsonSchema() };
  }

  private compactionRequest(
    input: SemanticCompactionInput,
    requestId: string,
    model: string,
    capabilities: ProviderCapabilities
  ): CanonicalRequest {
    return {
      invocationId: input.invocationId,
      requestId,
      model,
      messages: [
        { id: this.ids.next(), role: "system", content: [{ type: "text", text: input.prompt }] },
        {
          id: this.ids.next(),
          role: "user",
          content: [{ type: "text", text: JSON.stringify({
            manifest: input.manifest,
            history: input.messages.map(withoutPrivateContinuation)
          }) }]
        }
      ],
      tools: [],
      primaryTerminal: {
        name: "return_context_summary",
        description: "返回本次完整历史的中文语义摘要。",
        inputSchema: {
          type: "object",
          properties: { summary: { type: "string", minLength: 1 } },
          required: ["summary"],
          additionalProperties: false
        }
      },
      toolChoice: { specific: "return_context_summary" },
      maxOutputTokens: Math.min(4_096, capabilities.maxOutputTokens)
    };
  }

  private async assemble(
    request: CanonicalRequest,
    signal: AbortSignal,
    onProgress: (progress: ProviderProgress) => void
  ): Promise<AssembledResponse> {
    const blocks = new Map<number, { kind: "text" | "reasoning" | "tool-call" | "opaque"; text: string; opaqueValue?: JsonValue; providerIndex?: number; callId?: string; toolName?: string; toolStarted: boolean; ended: boolean }>();
    let finishReason: ProviderFinishReason | undefined;
    let responseId: string | undefined;
    let responseStarted = false;
    let responseEnded = false;
    const usage = createUsageAccumulator();
    const cost = createCostAccumulator();
    const stream = this.components.provider.stream(request, {
      invocationId: request.invocationId, requestId: request.requestId, attempt: 1, signal,
      resolvedCapabilities: this.components.provider.capabilities(request.model), usage, cost, onProgress
    });
    try {
      for await (const event of stream) {
        if (signal.aborted) throw signal.reason;
        if (responseEnded) throw new RuntimeError("provider-contract", "Provider emitted an event after response-end");
        if (event.type === "response-start") {
          if (responseStarted) throw new RuntimeError("provider-contract", "Provider emitted response-start more than once");
          responseStarted = true;
        } else if (event.type !== "transport-error" && !responseStarted) {
          throw new RuntimeError("provider-contract", "Provider emitted response content before response-start");
        }
        this.consumeEvent(event, blocks, usage, cost, (id) => { responseId = id; }, (reason) => { finishReason = reason; });
        if (event.type === "response-end") responseEnded = true;
      }
    } catch (cause) {
      if (signal.aborted) {
        const cancelled = signal.reason instanceof RuntimeError
          ? signal.reason
          : new RuntimeError("cancelled", signal.reason instanceof Error ? signal.reason.message : "Invocation cancelled");
        throw cancelled.withProviderDiagnostics(usage.snapshot(), cost.snapshotUsd());
      }
      throw cause;
    }
    if (signal.aborted) {
      const cancelled = signal.reason instanceof RuntimeError
        ? signal.reason
        : new RuntimeError("cancelled", signal.reason instanceof Error ? signal.reason.message : "Invocation cancelled");
      throw cancelled.withProviderDiagnostics(usage.snapshot(), cost.snapshotUsd());
    }
    if (!responseStarted) throw new RuntimeError("provider-contract", "Provider stream ended before response-start");
    if (!responseEnded || !finishReason) throw new RuntimeError("provider-contract", "Provider stream ended before response-end");
    if (finishReason === "cancelled") {
      throw new RuntimeError("cancelled", "Provider response was cancelled");
    }
    if (finishReason === "error") {
      throw new RuntimeError("provider-contract", "Provider ended the response with an error");
    }
    if (finishReason === "unknown") {
      throw new RuntimeError("provider-contract", "Provider ended the response without a usable finish reason");
    }
    if ([...blocks.values()].some((block) => !block.ended)) throw new RuntimeError("provider-contract", "Provider stream ended with an incomplete block");
    const content: AssistantContentBlock[] = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => {
      if (block.kind === "text") return { type: "text", text: block.text };
      if (block.kind === "reasoning") return { type: "reasoning", value: block.text };
      if (block.kind === "opaque") return { type: "opaque", value: block.opaqueValue ?? block.text };
      let parsedInput: JsonValue | undefined;
      let parseError: { code: string; message: string } | undefined;
      try { parsedInput = JSON.parse(block.text) as JsonValue; }
      catch { parseError = { code: "invalid-json", message: "工具参数不是有效的 JSON" }; }
      return { type: "tool_call", providerIndex: block.providerIndex, callId: block.callId, toolName: block.toolName, rawInput: block.text, parsedInput, parseError, completeness: "complete" };
    });
    const calls = content.filter((block): block is ToolCallBlock => block.type === "tool_call");
    if (finishReason === "length" && calls.length > 0) {
      throw new RuntimeError("provider-contract", "Provider truncated a tool call at its output limit");
    }
    const callIds = new Set<string>();
    for (const call of calls) {
      if (!call.callId || !call.toolName) {
        throw new RuntimeError("provider-contract", "Provider omitted tool call identity");
      }
      if (callIds.has(call.callId)) {
        throw new RuntimeError("provider-contract", `Provider reused tool call ID ${call.callId}`);
      }
      callIds.add(call.callId);
    }
    return {
      message: {
        id: this.ids.next(), role: "assistant", content, completeness: "complete", stop: finishReason,
        provider: { provider: this.components.provider.id, model: this.components.provider.model, responseId }
      },
      usage: usage.snapshot(),
      estimatedCostUsd: cost.snapshotUsd()
    };
  }

  private consumeEvent(
    event: ProviderEvent,
    blocks: Map<number, { kind: "text" | "reasoning" | "tool-call" | "opaque"; text: string; opaqueValue?: JsonValue; providerIndex?: number; callId?: string; toolName?: string; toolStarted: boolean; ended: boolean }>,
    usage: UsageAccumulator,
    cost: CostAccumulator,
    response: (id?: string) => void,
    finish: (reason: ProviderFinishReason) => void
  ): void {
    switch (event.type) {
      case "response-start": response(event.providerResponseId); break;
      case "opaque-block": {
        if (blocks.has(event.index)) throw new RuntimeError("provider-contract", "Provider reused opaque block index");
        blocks.set(event.index, { kind: "opaque", text: "", opaqueValue: structuredClone(event.value), toolStarted: false, ended: true });
        break;
      }
      case "block-start": {
        if (blocks.has(event.index)) throw new RuntimeError("provider-contract", `Provider reused block index ${event.index}`);
        blocks.set(event.index, { kind: event.block, text: "", toolStarted: false, ended: false });
        break;
      }
      case "tool-call-start": {
        const block = blocks.get(event.index);
        if (!block || block.kind !== "tool-call") throw new RuntimeError("provider-contract", "Tool call started outside a tool block");
        if (block.ended) throw new RuntimeError("provider-contract", "Tool call started after its block ended");
        if (block.toolStarted) throw new RuntimeError("provider-contract", "Tool call started more than once");
        block.toolStarted = true; block.providerIndex = event.providerIndex; block.callId = event.callId; block.toolName = event.toolName; break;
      }
      case "text-delta": {
        const block = blocks.get(event.index);
        if (!block || block.kind !== "text") throw new RuntimeError("provider-contract", "Text delta has no text block");
        if (block.ended) throw new RuntimeError("provider-contract", "Text delta arrived after its block ended");
        block.text += event.text; break;
      }
      case "tool-arguments-delta": {
        const block = blocks.get(event.index);
        if (!block || block.kind !== "tool-call") throw new RuntimeError("provider-contract", "Tool arguments have no tool block");
        if (block.ended) throw new RuntimeError("provider-contract", "Tool arguments arrived after their block ended");
        if (!block.toolStarted) throw new RuntimeError("provider-contract", "Tool arguments arrived before the tool call started");
        block.text += event.raw; break;
      }
      case "reasoning-delta": {
        const block = blocks.get(event.index);
        if (!block || block.kind !== "reasoning") throw new RuntimeError("provider-contract", "Reasoning delta has no reasoning block");
        if (block.ended) throw new RuntimeError("provider-contract", "Reasoning delta arrived after its block ended");
        block.text += typeof event.value === "string" ? event.value : JSON.stringify(event.value); break;
      }
      case "block-end": {
        const block = blocks.get(event.index);
        if (!block) throw new RuntimeError("provider-contract", "Unknown block ended");
        if (block.ended) throw new RuntimeError("provider-contract", "Provider ended a block more than once");
        block.ended = true; break;
      }
      case "usage": usage.addUsage(event.usage); break;
      case "response-end": finish(event.finishReason); break;
      case "transport-error": {
        const error = event.error.code === "response-start" || event.error.code === "stream-idle"
          ? new RuntimeError("deadline", event.error.message, event.error.code)
          : event.error.code === "cancelled"
            ? new RuntimeError("cancelled", event.error.message)
            : event.error.code === "provider-network"
              ? new RuntimeError("provider-network", event.error.message)
              : event.error.code === "authentication" || event.error.code === "rate-limit"
                || event.error.code === "billing"
                || event.error.code === "provider" || event.error.code === "capability"
                || event.error.code === "provider-contract"
                ? new RuntimeError(event.error.code, event.error.message)
                : new RuntimeError("provider-contract", event.error.message);
        throw error
          .withProviderDiagnostics(usage.snapshot(), cost.snapshotUsd());
      }
    }
  }

  private repair(text: string): CanonicalMessage {
    return { id: this.ids.next(), role: "user", content: [{ type: "text", text }] };
  }

  private terminalPreparation(terminalName: string): CanonicalMessage {
    return this.repair(
      `停止探索。不要继续读取、搜索或返回文字回答。下一轮只使用已有信息，并单独调用 ${terminalName}。必须调用这个工具才能完成任务。`
    );
  }
}
