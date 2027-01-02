import { traceDetails } from "./traceDetails";
import type { JsonValue } from "../shared/json";
import { auditFields, compactAuditFields, publishAudit } from "./audit";
import { journalPayload } from "./modelHistory";
import { contextTool } from "./contextTool";
import type { RuntimeAuditEvent } from "./persistence";
import type { ExecutionJournal, ExecutionJournalEvent, RuntimeComponents, TaskProfile } from "./types";

export type AppendEvent = (type: string, payload: JsonValue, auditExtras?: Partial<RuntimeAuditEvent>, validation?: {paths:string[];reason:string}) => Promise<void>;

export function createJournalWriter(
  { executionJournal, auditLog, traceSink, provider, tools, contextMode }: RuntimeComponents,
  task: TaskProfile<unknown, unknown>,
  { invocationId, projectId, ids, clock }: {
    invocationId: string;
    projectId: string;
    ids: { next(): string };
    clock: { now(): number };
  }
): AppendEvent {
  let sequence = 0;
  const auditableToolNames = new Set([task.primaryTerminal.name, ...tools.map((tool) => tool.name)]);
  if (contextMode === "folding" && task.tools.length) auditableToolNames.add(contextTool.name);
  return async (type, payload, extras = {}, validation) => {
    const event: ExecutionJournalEvent = {
      eventId: ids.next(), invocationId, sequence: ++sequence, version: 1,
      occurredAt: new Date(clock.now()).toISOString(), type, payload: journalPayload(type, payload)
    };
    await executionJournal.append(event);
    if (!auditLog && !traceSink) return;
    publishAudit(auditLog, traceSink, {
      eventId: `audit:${event.eventId}`,
      invocationId,
      sequence: event.sequence,
      projectId,
      taskId: task.id,
      taskVersion: task.version,
      provider: provider.id,
      model: provider.model,
      eventType: type,
      promptVersion: task.version,
      schemaVersion: `${task.input.version}/${task.primaryTerminal.input.version}`,
      occurredAt: event.occurredAt,
      ...auditFields(payload, auditableToolNames),
      ...compactAuditFields(extras)
    }, () => traceDetails(type, event.payload, validation));
  };
}

export class MemoryExecutionJournal implements ExecutionJournal {
  private readonly events: ExecutionJournalEvent[] = [];

  async append(event: ExecutionJournalEvent): Promise<void> {
    if (this.events.some((existing) => existing.eventId === event.eventId)) return;
    const previous = this.events.filter((existing) => existing.invocationId === event.invocationId).at(-1);
    if (previous && event.sequence !== previous.sequence + 1) {
      throw new Error(`Journal sequence must follow ${previous.sequence}`);
    }
    this.events.push(structuredClone(event));
  }

  async read(invocationId: string): Promise<readonly ExecutionJournalEvent[]> {
    return this.events.filter((event) => event.invocationId === invocationId).map((event) => structuredClone(event));
  }
}
