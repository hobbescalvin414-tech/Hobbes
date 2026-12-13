import { randomUUID } from "node:crypto";
import type { CruiseDebugEvent } from "../app/cruise";
import type { DeveloperLogEvent, DeveloperLogSnapshot } from "../domain/developerLog";
import type { ProviderReasoningLogEntry } from "../runtime/deepSeekProvider";
import type { RuntimeTraceEvent, TraceSink } from "../runtime/persistence";

type Listener = (event: DeveloperLogEvent) => void;

export class DeveloperLog implements TraceSink {
  private readonly events: DeveloperLogEvent[] = [];
  private readonly listeners = new Set<Listener>();

  publish(event: RuntimeTraceEvent): void {
    if (event.eventType === "provider/completed") return;
    this.record({
      occurredAt: event.occurredAt,
      source: "runtime",
      kind: event.eventType,
      summary: runtimeSummary(event),
      projectId: event.projectId,
      invocationId: event.invocationId,
      requestId: event.requestId,
      level: event.errorCode || event.status === "failed" || event.status === "emergency-stopped" ? "error" : "info",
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
    this.record({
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
    const invocationIds = projectId
      ? new Set(this.events.filter((event) => event.projectId === projectId).map((event) => event.invocationId).filter(Boolean))
      : null;
    return {
      available: true,
      events: this.events.filter((event) => !projectId || event.projectId === projectId || (event.invocationId && invocationIds?.has(event.invocationId)))
    };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private record(event: Omit<DeveloperLogEvent, "id">): void {
    const value = { id: randomUUID(), ...event };
    this.events.push(value);
    for (const listener of this.listeners) listener(value);
  }
}

function runtimeSummary(event: RuntimeTraceEvent): string {
  if (event.eventType === "invocation/started") return `Invocation 开始：${event.taskId}`;
  if (event.eventType === "invocation/completed") return `Invocation ${statusLabel(event.status)}`;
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

function cleanDetail(event: RuntimeTraceEvent): Record<string, string | number | null> {
  const entries = Object.entries(event).filter(([key, value]) =>
    ["taskId", "taskVersion", "provider", "model", "status", "toolName", "terminalName", "durationMs",
      "sourceRevision", "promptVersion", "schemaVersion", "errorCode", "contentHash", "byteLength", "compactionCount"].includes(key)
      && value !== undefined
  );
  return Object.fromEntries(entries) as Record<string, string | number | null>;
}
