import { AsyncLocalStorage } from "node:async_hooks";
import { LogArchive } from "./logArchive";
import type { LogFilter } from "../domain/developerLog";
import type { JsonObject } from "../shared/json";
import { randomUUID } from "node:crypto";
import type { CruiseDebugEvent } from "../app/cruise";
import type { DeveloperLogEvent, DeveloperLogSnapshot } from "../domain/developerLog";
import type { ProviderReasoningLogEntry } from "../runtime/deepSeekProvider";
import type { RuntimeTraceEvent, TraceSink } from "../runtime/persistence";

type Listener = (event: DeveloperLogEvent) => void;

export class DeveloperLog implements TraceSink {
  private readonly events: DeveloperLogEvent[] = [];
  private readonly listeners = new Set<Listener>();

  readonly operation = new AsyncLocalStorage<string>();
  readonly detailed = true;
  private archive?: LogArchive;
  private readonly deleted = new Set<string>();
  private readonly session = randomUUID();

  constructor(path?: string, readonly development = true) {
    if (path) try { this.archive = new LogArchive(path); } catch { /* bounded memory fallback */ }
  }

  close() {
    try { this.archive?.close(); } catch { /* diagnostics never block shutdown */ }
    this.archive = undefined;
  }

  remove(project: string) {
    this.deleted.add(project);
    for (let i=this.events.length-1;i>=0;i--) if (this.events[i].projectId === project) this.events.splice(i,1);
    try { this.archive?.remove(project); } catch { this.close(); }
  }

  async page(project: string, filter: LogFilter): Promise<DeveloperLogSnapshot> {
    const base = { available:true, development:this.development };
    if (this.archive && !this.archive.failed && filter.source !== "reasoning") {
      try {
        const page = await this.archive.page(project,filter);
        if (this.deleted.has(project)) return { ...base, events:[] };
        if (this.archive && !this.archive.failed) return { ...base, persistent:true, ...page };
      } catch { this.close(); }
    }
    const events = this.snapshot(project).events.reverse().filter(event =>
      (filter.source ? filter.source === event.source : event.source !== "reasoning") && (!filter.issues || event.level !== "info") &&
      (!filter.invocationId || filter.invocationId === event.invocationId) &&
      (!filter.search || JSON.stringify(event).toLowerCase().includes(filter.search.toLowerCase())));
    return { ...base, persistent:!!this.archive && !this.archive.failed, events };
  }

  activity(projectId: string, kind: string, summary: string, detail: JsonObject,
    level: DeveloperLogEvent["level"] = "info", source: "activity" | "retrieval" = "activity", requestId?: string) {
    this.record({ projectId, kind, summary, detail, level, source, requestId, occurredAt:new Date().toISOString() });
  }

  publish(event: RuntimeTraceEvent): void {
    this.record({
      occurredAt: event.occurredAt,
      source: "runtime",
      kind: event.eventType,
      summary: runtimeSummary(event),
      projectId: event.projectId,
      invocationId: event.invocationId,
      requestId: event.requestId,
      level: event.errorCode || event.status === "failed" || event.status === "emergency-stopped" || event.status === "error" ? "error" :
        ["cancelled","rejected","skipped"].includes(event.status ?? "") || event.eventType === "protocol/repairing" ? "warning" : "info",
      detail: cleanDetail(event)
    });
  }

  recordCruise(event: CruiseDebugEvent): void {
    this.record({
      occurredAt: event.occurredAt,
      source: "scheduler",
      kind: event.type,
      summary: event.summary,
      projectId: event.projectId,
      invocationId: event.invocationId,
      level: event.level ?? "info",
      detail: event.detail
    });
  }

  recordReasoning(entry: ProviderReasoningLogEntry): void {
    if (!this.development) return;
    this.record({
      projectId: this.events.findLast(item => item.source === "runtime" && item.invocationId === entry.invocationId)?.projectId,
      occurredAt: entry.occurredAt,
      source: "reasoning",
      kind: `provider.reasoning.${entry.status}`,
      summary: `模型推理 ${entry.status === "completed" ? "完成" : entry.status === "cancelled" ? "取消" : "失败"}`,
      invocationId: entry.invocationId,
      requestId: entry.requestId,
      level: entry.status === "failed" ? "error" : entry.status === "cancelled" ? "warning" : "info",
      detail: {
        provider: entry.provider,
        model: entry.model,
        attempt: entry.attempt,
        status: entry.status,
        finishReason: entry.finishReason ?? null,
        errorCode: entry.errorCode ?? null,
        chunks: entry.chunks,
        reasoningContent: entry.reasoningContent
      }
    });
  }

  snapshot(projectId?: string): DeveloperLogSnapshot {
    return {
      available: true,
      events: this.events.filter((event) => !projectId || event.projectId === projectId)
    };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private record(event: Omit<DeveloperLogEvent, "id">): void {
    if (event.projectId && this.deleted.has(event.projectId)) return;
    const value = { id: randomUUID(), ...event, detail: { session: this.session, operationId:this.operation.getStore() ?? null,
      ...(event.detail && typeof event.detail === "object" ? event.detail : {}) } };
    this.archive?.enqueue(value);
    if (this.events.length >= 500) this.events.shift();
    this.events.push(value);
    for (const listener of this.listeners) try { listener(value); } catch { /* isolate observers */ }
  }
}

function runtimeSummary(event: RuntimeTraceEvent): string {
  if (event.eventType === "invocation/started") return `Invocation 开始：${event.taskId}`;
  if (event.eventType === "invocation/completed") return `Invocation ${statusLabel(event.status)}`;
  if (event.eventType === "provider/completed") return `模型 ${event.status ?? "完成"} · ${event.durationMs ?? "?"} ms · ${event.totalTokens ?? "?"} tokens`;
  if (event.eventType === "tool/rejected") return `工具被拒绝 · ${event.toolName ?? "unknown"}`;
  if (event.eventType === "provider/requested") return "请求模型";
  if (event.eventType === "tool/requested") return `调用工具：${event.toolName ?? "unknown"}`;
  if (event.eventType === "tool/completed") return `工具完成：${event.toolName ?? "unknown"}`;
  if (event.eventType === "context/compacted") return "上下文压缩完成";
  if (event.eventType === "context/reduced") return "上下文裁剪完成";
  if (event.eventType === "protocol/repairing") return "修复模型协议输出";
  return event.eventType;
}

function statusLabel(status?: string): string {
  if (status === "succeeded") return "成功";
  if (status === "cancelled") return "取消";
  if (status === "failed") return "失败";
  if (status === "emergency-stopped") return "紧急停止";
  return status ?? "结束";
}

function cleanDetail(event: RuntimeTraceEvent): JsonObject {
  const keys = ["sequence","productSessionId","taskId","taskVersion","provider","model","status","toolName","terminalName",
    "durationMs","sourceRevision","promptVersion","schemaVersion","errorCode","contentHash","byteLength","compactionCount",
    "tokenLength","inputTokens","outputTokens","totalTokens","cacheReadTokens","cacheWriteTokens","reasoningTokens",
    "providerRequests","requestKind","firstContentMs","estimatedCostUsd","retryCount"];
  return Object.fromEntries(Object.entries(event).filter(([key,value]) =>
    (keys.includes(key) || key === "diagnostics") && value !== undefined)) as JsonObject;
}
