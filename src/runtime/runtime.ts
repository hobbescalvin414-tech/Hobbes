import { createHash, randomUUID } from "node:crypto";
import type { JsonValue } from "../shared/json";
import { ContextRecovery, ContextRecoveryError } from "./recovery";
import { MemoryContentReferenceStore, type RuntimeAuditEvent, type RuntimeTraceEvent } from "./persistence";
import type {
  AssistantContentBlock,
  CanonicalMessage,
  CanonicalRequest,
  ExecutionJournalEvent,
  ProviderEvent,
  ProviderCapabilities,
  ProviderFinishReason,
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

const PROVIDER_REQUEST_MS = 60_000;
const EXTREME_TRANSITION_FUSE = 10_000;
const TERMINAL_PREPARATION_TURN = 8;

export class RuntimeError extends Error {
  providerUsage?: ProviderUsage;
  estimatedCostUsd?: number;

  constructor(readonly code: "cancelled" | "provider-contract" | "tool" | "emergency-stop" | "validation" | "context-exhausted" | "compaction-circuit-open" | "unsafe-compaction-boundary", message: string) {
    super(message);
  }

  withProviderDiagnostics(usage: ProviderUsage, estimatedCostUsd?: number): this {
    this.providerUsage = usage;
    this.estimatedCostUsd = estimatedCostUsd;
    return this;
  }
}

type AssembledResponse = {
  message: Extract<CanonicalMessage, { role: "assistant" }>;
  usage: ProviderUsage;
  estimatedCostUsd?: number;
};

export class AgentRuntime {
  private readonly ids: { next(): string };
  private readonly clock: { now(): number };
  private readonly contentStore;

  constructor(private readonly components: RuntimeComponents) {
    this.ids = components.ids ?? { next: randomUUID };
    this.clock = components.clock ?? { now: Date.now };
    this.contentStore = components.contentReferenceStore ?? new MemoryContentReferenceStore();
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
    const startedAt = new Date(startedAtMs).toISOString();
    const messages: CanonicalMessage[] = [];
    const usage: ProviderUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, providerRequests: 0 };
    let estimatedCostUsd = 0;
    let hasEstimatedCost = false;
    const toolTrace: RuntimeToolTrace[] = [];
    const sourceVersions: SourceVersion[] = [];
    const internalEvidence: EvidenceRecord[] = [];
    const evidencedMessages = new Set<string>();
    const errors: RuntimeDiagnosticError[] = [];
    const seenCallIds = new Set<string>();
    let sequence = 0;
    let transitions = 0;
    let modelTurns = 0;
    let requireTerminal = false;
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
        occurredAt: new Date(this.clock.now()).toISOString(), type, payload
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
      const capabilities = this.components.provider.capabilities(this.components.provider.model);
      const recovery = new ContextRecovery({
        contentStore: this.contentStore,
        countTokens: (request) => this.components.provider.countTokens(request),
        nextId: () => this.ids.next(),
        contextWindow: capabilities.contextWindow,
        outputReserve: capabilities.maxOutputTokens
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
          } else if (event.type === "context/compacted") {
            emit({ type: "context/compacting", invocationId });
          }
          await append(event.type, event as unknown as JsonValue);
        }
        await append("context/accounted", {
          currentTokens: recovery.ledger.context.currentTokens,
          peakTokens: recovery.ledger.context.peakTokens,
          reducedTokens: recovery.ledger.context.reducedTokens,
          compactions: recovery.ledger.context.compactions
        });
        await this.issueRequestEvidence(request.messages, invocationId, internalEvidence, evidencedMessages, append);
        await append("provider/requested", request as unknown as JsonValue);
        emit({ type: "provider/requested", invocationId, requestId });
        const assembled = await this.assemble(request, signal);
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
          messages.push(this.repair("Use a granted tool or finish with the declared primary terminal action."));
          if (modelTurns >= TERMINAL_PREPARATION_TURN) {
            messages.push(this.terminalPreparation(task.primaryTerminal.name));
            requireTerminal = true;
          }
          emit({ type: "protocol/repairing", invocationId, category: "missing-tool-call" });
          continue;
        }
        const terminalCalls = calls.filter((call) => call.toolName === task.primaryTerminal.name);
        if (terminalCalls.length > 0) {
          if (calls.length !== 1 || terminalCalls.length !== 1) {
            await this.rejectCalls(calls, "The primary terminal action must be called alone.", messages, toolTrace, append, emit, invocationId);
            continue;
          }
          const call = terminalCalls[0];
          const invalid = this.validateCall(call, task.primaryTerminal.input);
          if (invalid) {
            messages.push(this.toolError(call, invalid));
            await append("tool/rejected", messages.at(-1) as unknown as JsonValue);
            toolTrace.push({ callId: call.callId!, toolName: call.toolName!, outcome: "rejected" });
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
        await this.executeCalls(task, calls, project, invocationId, requestId, signal, messages, toolTrace, errors, sourceVersions, append, emit);
        if (modelTurns >= TERMINAL_PREPARATION_TURN && !requireTerminal) {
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
        await append("invocation/completed", { status, code: error.code }, {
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
    append: (type: string, payload: JsonValue, auditExtras?: Partial<RuntimeAuditEvent>) => Promise<void>
  ): Promise<void> {
    for (const message of messages) {
      const descriptor = this.evidenceDescriptor(message);
      if (!descriptor) continue;
      const serialized = JSON.stringify(message.content);
      const key = `${message.id}:${createHash("sha256").update(serialized).digest("hex")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      destination.push(await this.issueEvidence(
        invocationId,
        descriptor.kind,
        descriptor.revisions,
        descriptor.authority,
        message.content,
        append
      ));
    }
  }

  private evidenceDescriptor(message: CanonicalMessage): {
    kind: string;
    revisions: readonly SourceVersion[];
    authority: EvidenceRecord["authority"];
  } | undefined {
    if (message.role === "tool" && message.status === "ok") {
      const revisions = this.sourceVersionsFromToolMessage(message);
      const tool = this.components.tools.find((candidate) => candidate.name === message.toolName);
      const authority = tool?.access.includes("author-annotations:read")
        ? "author-annotation"
        : tool?.access.includes("project-memory:read")
          ? "project-memory"
          : "manuscript";
      return { kind: `tool:${message.toolName}`, revisions, authority };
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

  private sourceVersionsFromToolMessage(message: ToolResultMessage): SourceVersion[] {
    for (const block of message.content) {
      if (block.type !== "json") continue;
      const value = block.value;
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const direct = this.sourceVersionsFrom(value);
      if (direct.length > 0) return direct;
      const nested = value.sourceVersions;
      if (Array.isArray(nested)) return this.sourceVersionsFrom({ sourceVersions: nested });
    }
    return [];
  }

  private prompt<Input, Result>(task: TaskProfile<Input, Result>): string {
    return [task.objective, ...task.instructions.map((section) => section.text), `Finish only by calling ${task.primaryTerminal.name}.`].join("\n\n");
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
                : requirement === "required-tool-choice" ? capabilities.toolChoice.has("required")
                  : false;
      if (!met) throw new RuntimeError("validation", `Provider capability requirement is not met: ${requirement}`);
    }
  }

  private providerTool(tool: ToolDefinition<unknown, unknown>) {
    return { name: tool.name, description: tool.description, inputSchema: tool.input.jsonSchema() };
  }

  private async assemble(request: CanonicalRequest, signal: AbortSignal): Promise<AssembledResponse> {
    const blocks = new Map<number, { kind: "text" | "reasoning" | "tool-call" | "opaque"; text: string; providerIndex?: number; callId?: string; toolName?: string; toolStarted: boolean; ended: boolean }>();
    let finishReason: ProviderFinishReason | undefined;
    let responseId: string | undefined;
    let responseStarted = false;
    let responseEnded = false;
    const usage = createUsageAccumulator();
    const cost = createCostAccumulator();
    const deadline = this.clock.now() + PROVIDER_REQUEST_MS;
    const stream = this.components.provider.stream(request, {
      invocationId: request.invocationId, requestId: request.requestId, attempt: 1, signal, deadline,
      resolvedCapabilities: this.components.provider.capabilities(request.model), usage, cost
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
    if (finishReason === "length") {
      throw new RuntimeError("provider-contract", "Provider response was truncated by its output limit");
    }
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
      if (block.kind === "opaque") return { type: "opaque", value: block.text };
      let parsedInput: JsonValue | undefined;
      let parseError: { code: string; message: string } | undefined;
      try { parsedInput = JSON.parse(block.text) as JsonValue; }
      catch { parseError = { code: "invalid-json", message: "Tool arguments are not valid JSON" }; }
      return { type: "tool_call", providerIndex: block.providerIndex, callId: block.callId, toolName: block.toolName, rawInput: block.text, parsedInput, parseError, completeness: "complete" };
    });
    const calls = content.filter((block): block is ToolCallBlock => block.type === "tool_call");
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
    blocks: Map<number, { kind: "text" | "reasoning" | "tool-call" | "opaque"; text: string; providerIndex?: number; callId?: string; toolName?: string; toolStarted: boolean; ended: boolean }>,
    usage: UsageAccumulator,
    cost: CostAccumulator,
    response: (id?: string) => void,
    finish: (reason: ProviderFinishReason) => void
  ): void {
    switch (event.type) {
      case "response-start": response(event.providerResponseId); break;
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
        throw new RuntimeError("provider-contract", event.error.message)
          .withProviderDiagnostics(usage.snapshot(), cost.snapshotUsd());
      }
    }
  }

  private validateCall(call: ToolCallBlock, schema: { safeParse(value: unknown): { success: boolean } }): string | undefined {
    if (!call.callId) return "Provider omitted the tool call ID.";
    if (!call.toolName) return "Provider omitted the tool name.";
    if (call.parseError) return call.parseError.message;
    if (!schema.safeParse(call.parsedInput).success) return "Tool arguments failed local schema validation.";
    return undefined;
  }

  private async executeCalls<Input, Result>(
    task: TaskProfile<Input, Result>, calls: readonly ToolCallBlock[], project: ProjectContext, invocationId: string,
    requestId: string, signal: AbortSignal, messages: CanonicalMessage[], trace: RuntimeToolTrace[], errors: RuntimeDiagnosticError[],
    sourceVersions: SourceVersion[],
    append: (type: string, payload: JsonValue) => Promise<void>, emit: (event: RuntimeActivityEvent) => void
  ): Promise<void> {
    for (const [index, call] of calls.entries()) {
      if (!call.callId) throw new RuntimeError("provider-contract", "Provider omitted the tool call ID");
      if (!call.toolName) throw new RuntimeError("provider-contract", "Provider omitted the tool name");
      if (signal.aborted) {
        await this.settleCancelledCalls(calls.slice(index), "skipped", messages, trace, append, emit, invocationId);
        throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
      }
      const grant = task.tools.find((candidate) => candidate.toolName === call.toolName);
      const tool = this.components.tools.find((candidate) => candidate.name === call.toolName);
      let rejection: { message: string; retryableByModel: boolean } | undefined;
      if (!grant || !tool) {
        rejection = { message: "Tool is not granted for this task.", retryableByModel: true };
      } else {
        const invalid = this.validateCall(call, tool.input);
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
        const result = this.toolError(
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
        const context = { invocationId, requestId, signal, deadline: this.clock.now() + PROVIDER_REQUEST_MS, project };
        const domain = await tool.validate?.(parsed, context);
        if (signal.aborted) throw signal.reason;
        if (signal.aborted) {
          await this.settleCancelledCalls([call], "cancelled", messages, trace, append, emit, invocationId);
          await this.settleCancelledCalls(calls.slice(index + 1), "skipped", messages, trace, append, emit, invocationId);
          throw signal.reason instanceof Error ? signal.reason : new RuntimeError("cancelled", "Invocation cancelled");
        }
        if (domain && !domain.ok) {
          const result = this.toolError(call, domain.message, domain.code, domain.retryableByModel);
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
          await this.settleCancelledCalls([call], "cancelled", messages, trace, append, emit, invocationId);
          await this.settleCancelledCalls(calls.slice(index + 1), "skipped", messages, trace, append, emit, invocationId);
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
          await this.settleCancelledCalls(calls.slice(index + 1), "skipped", messages, trace, append, emit, invocationId);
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

  private collectSourceVersions(output: unknown, destination: SourceVersion[]): void {
    for (const version of this.sourceVersionsFrom(output)) {
      if (!destination.some((item) => item.source === version.source && item.id === version.id && item.revision === version.revision)) {
        destination.push(version);
      }
    }
  }

  private sourceVersionsFrom(output: unknown): SourceVersion[] {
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

  private async settleCancelledCalls(
    calls: readonly ToolCallBlock[], status: "cancelled" | "skipped", messages: CanonicalMessage[], trace: RuntimeToolTrace[],
    append: (type: string, payload: JsonValue) => Promise<void>, emit: (event: RuntimeActivityEvent) => void, invocationId: string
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

  private async rejectCalls(
    calls: readonly ToolCallBlock[], reason: string, messages: CanonicalMessage[], trace: RuntimeToolTrace[],
    append: (type: string, payload: JsonValue) => Promise<void>, emit: (event: RuntimeActivityEvent) => void, invocationId: string
  ): Promise<void> {
    for (const call of calls) {
      if (!call.callId || !call.toolName) throw new RuntimeError("provider-contract", "Provider omitted call identity");
      const result = this.toolError(call, reason);
      messages.push(result); trace.push({ callId: call.callId, toolName: call.toolName, outcome: "rejected" });
      await append("tool/rejected", result as unknown as JsonValue);
      emit({ type: "tool/completed", invocationId, callId: call.callId, toolName: call.toolName, outcome: "rejected" });
    }
  }

  private toolError(call: ToolCallBlock, message: string, code = "invalid-tool-call", retryableByModel = true): ToolResultMessage {
    if (!call.callId || !call.toolName) throw new RuntimeError("provider-contract", "Cannot return a result without call identity");
    return {
      id: this.ids.next(), role: "tool", callId: call.callId, toolName: call.toolName, status: "rejected",
      content: [{ type: "json", value: { error: { code, message, retryableByModel } } }]
    };
  }

  private repair(text: string): CanonicalMessage {
    return { id: this.ids.next(), role: "user", content: [{ type: "text", text }] };
  }

  private terminalPreparation(terminalName: string): CanonicalMessage {
    return this.repair(
      `The exploration threshold has been reached. Do not read or search again. On the next turn, use the information already available and call ${terminalName}.`
    );
  }
}

function auditFields(payload: JsonValue, auditableToolNames: ReadonlySet<string>): Partial<RuntimeAuditEvent> {
  if (!isRecord(payload)) return {};
  const toolName = stringField(payload.toolName);
  const terminalName = stringField(payload.terminalName);
  return compactAuditFields({
    status: stringField(payload.status),
    requestId: stringField(payload.requestId),
    toolName: toolName && auditableToolNames.has(toolName) ? toolName : undefined,
    terminalName: terminalName && auditableToolNames.has(terminalName) ? terminalName : undefined,
    durationMs: numberField(payload.durationMs),
    inputTokens: numberField(payload.inputTokens),
    outputTokens: numberField(payload.outputTokens),
    totalTokens: numberField(payload.totalTokens),
    estimatedCostUsd: numberField(payload.estimatedCostUsd),
    retryCount: numberField(payload.retryCount),
    compactionCount: numberField(payload.compactionCount),
    errorCode: stringField(payload.code)
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function compactAuditFields(value: Partial<RuntimeAuditEvent>): Partial<RuntimeAuditEvent> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function toTraceEvent(event: RuntimeAuditEvent): RuntimeTraceEvent {
  const { eventId, ...trace } = event;
  void eventId;
  return trace;
}

function createUsageAccumulator(): UsageAccumulator {
  const value: ProviderUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, providerRequests: 0 };
  return {
    addRequest() { value.providerRequests += 1; },
    addUsage(usage) {
      value.inputTokens += usage.inputTokens;
      value.outputTokens += usage.outputTokens;
      value.totalTokens += usage.totalTokens;
    },
    snapshot() { return { ...value }; }
  };
}

function createCostAccumulator(): CostAccumulator {
  let total = 0;
  let hasCost = false;
  return {
    addUsd(amount) {
      if (!Number.isFinite(amount) || amount < 0) return;
      total += amount;
      hasCost = true;
    },
    snapshotUsd() { return hasCost ? total : undefined; }
  };
}

async function fitInitialManuscriptRequest(
  request: CanonicalRequest,
  activeDocumentId: string,
  countTokens: (request: CanonicalRequest) => Promise<{ inputTokens: number }>,
  capacity: number
): Promise<CanonicalRequest> {
  if ((await countTokens(request)).inputTokens <= capacity) return request;
  const index = request.messages.findIndex((message) => message.role === "user" && message.content.some((block) =>
    block.type === "text" && parseContext(block.text)?.contextKind === "nearby-manuscript"
  ));
  if (index < 0) return request;
  const original = request.messages[index];
  if (original.role !== "user") return request;
  const block = original.content.find((item) => item.type === "text");
  if (!block || block.type !== "text") return request;
  const payload = parseContext(block.text);
  if (!payload) return request;
  const window = payload.content as ManuscriptWindowPayload | undefined;
  if (!window || !Array.isArray(window.fragments)) return request;
  const maximum = window.fragments.reduce((total, fragment) => total + [...fragment.text].length, 0);
  let low = 0;
  let high = maximum;
  let best = replaceManuscriptWindow(request, index, payload, shrinkManuscriptWindow(window, activeDocumentId, 0));
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = replaceManuscriptWindow(request, index, payload, shrinkManuscriptWindow(window, activeDocumentId, middle));
    if ((await countTokens(candidate)).inputTokens <= capacity) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

type ManuscriptFragmentPayload = {
  documentId: string;
  title: string;
  order: number;
  revision: number;
  totalCharacters: number;
  includedStart: number;
  includedEnd: number;
  complete: boolean;
  text: string;
};

type ManuscriptWindowPayload = {
  activeDocumentId?: string;
  selectionStart?: number;
  activePosition: number;
  chaptersBefore: number;
  chaptersAfter: number;
  fragments: ManuscriptFragmentPayload[];
};

function shrinkManuscriptWindow(window: ManuscriptWindowPayload, fallbackActiveId: string, budget: number): ManuscriptWindowPayload {
  const activeId = window.activeDocumentId ?? fallbackActiveId;
  const active = window.fragments.find((fragment) => fragment.documentId === activeId);
  if (!active) return { ...window, fragments: [] };
  const previous = window.fragments.filter((fragment) => fragment.order < active.order).at(-1);
  const next = window.fragments.find((fragment) => fragment.order > active.order);
  const sides = Number(Boolean(previous)) + Number(Boolean(next));
  const reserved = Math.min(5_000, sides ? Math.floor(budget / (sides + 1)) : 0);
  const activeQuota = Math.min(active.totalCharacters, Math.max(0, budget - sides * reserved), [...active.text].length);
  let previousQuota = previous ? Math.min(previous.totalCharacters, reserved, [...previous.text].length) : 0;
  let nextQuota = next ? Math.min(next.totalCharacters, reserved, [...next.text].length) : 0;
  let remaining = budget - activeQuota - previousQuota - nextQuota;
  const previousRoom = previous ? Math.min(previous.totalCharacters, [...previous.text].length) - previousQuota : 0;
  const nextRoom = next ? Math.min(next.totalCharacters, [...next.text].length) - nextQuota : 0;
  const previousAdd = Math.min(previousRoom, Math.ceil(remaining / (previousRoom && nextRoom ? 2 : 1)));
  previousQuota += previousAdd;
  remaining -= previousAdd;
  nextQuota += Math.min(nextRoom, remaining);
  const selection = window.selectionStart ?? active.includedStart;
  const availableStart = active.includedStart;
  const availableEnd = active.includedEnd;
  const activeStart = Math.max(availableStart, Math.min(availableEnd - activeQuota, selection - Math.floor(activeQuota / 2)));
  const fragments = [
    previous && trimFragment(previous, Math.max(previous.includedStart, previous.includedEnd - previousQuota), previous.includedEnd),
    trimFragment(active, activeStart, activeStart + activeQuota),
    next && trimFragment(next, next.includedStart, next.includedStart + nextQuota)
  ].filter((value): value is ManuscriptFragmentPayload => value !== undefined && value.includedEnd > value.includedStart);
  return { ...window, fragments };
}

function trimFragment(fragment: ManuscriptFragmentPayload, start: number, end: number): ManuscriptFragmentPayload {
  const characters = [...fragment.text];
  const relativeStart = Math.max(0, start - fragment.includedStart);
  const relativeEnd = Math.min(characters.length, end - fragment.includedStart);
  return {
    ...fragment,
    includedStart: start,
    includedEnd: end,
    complete: start === 0 && end === fragment.totalCharacters,
    text: characters.slice(relativeStart, relativeEnd).join("")
  };
}

function replaceManuscriptWindow(
  request: CanonicalRequest,
  messageIndex: number,
  payload: Record<string, unknown>,
  window: ManuscriptWindowPayload
): CanonicalRequest {
  const messages = [...request.messages];
  const message = messages[messageIndex];
  if (message.role !== "user") return request;
  messages[messageIndex] = {
    ...message,
    content: message.content.map((block) => block.type === "text" ? {
      ...block,
      text: JSON.stringify({ ...payload, content: window })
    } : block)
  };
  return { ...request, messages };
}

function parseContext(value: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
