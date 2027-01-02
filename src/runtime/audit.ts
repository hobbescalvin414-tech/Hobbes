import type { JsonValue } from "../shared/json";
import type { AuditLog, RuntimeAuditEvent, RuntimeTraceEvent, TraceSink } from "./persistence";

export function publishAudit(log: AuditLog | undefined, trace: TraceSink | undefined, event: RuntimeAuditEvent, diagnostics?: () => JsonValue): void {
  if (log) void observe(() => log.appendAudit(event));
  if (trace) void observe(() => trace.publish(trace.detailed && diagnostics ? { ...toTraceEvent(event), diagnostics: diagnostics() } : toTraceEvent(event)));
}

async function observe(publish: () => void | Promise<void>): Promise<void> {
  try {
    await publish();
  } catch {
    // An optional observer must not interrupt the task or the other observer.
  }
}

export function auditFields(
  payload: JsonValue,
  auditableToolNames: ReadonlySet<string>
): Partial<RuntimeAuditEvent> {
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

export function compactAuditFields(
  value: Partial<RuntimeAuditEvent>
): Partial<RuntimeAuditEvent> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

export function toTraceEvent(event: RuntimeAuditEvent): RuntimeTraceEvent {
  const { eventId, ...trace } = event;
  void eventId;
  return trace;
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
