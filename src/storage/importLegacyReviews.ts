import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { reviewReportSchema, type ReviewReport } from "../domain/reviewReport";
import { SqliteReviewReportStore } from "./SqliteReviewReportStore";

type JournalRow = { invocation_id: string; project_id: string; created_at: string };
type EventRow = { type: string; occurred_at: string; sequence: number; payload_json: string };
const requestSchema = z.object({
  scope: z.enum(["full", "current", "selected"]),
  documents: z.array(z.object({ id: z.string().min(1), title: z.string(), revision: z.number().int().nonnegative() })).min(1)
});
const oldTerminalSchema = z.object({ content: z.string().trim().min(1) }).strict();

/** Recover only validated, successfully completed V1 critiques. Raw requests,
 * reasoning, and working messages remain solely in their original Journal. */
export function importLegacyReviews(database: DatabaseSync): { imported: number; skipped: number; failed: number } {
  const result = { imported: 0, skipped: 0, failed: 0 };
  const reports = new SqliteReviewReportStore(database);
  const journals = database.prepare(`SELECT j.invocation_id, j.project_id, j.created_at FROM runtime_journals j
    WHERE NOT EXISTS (SELECT 1 FROM review_journal_imports i WHERE i.invocation_id = j.invocation_id)
      AND EXISTS (SELECT 1 FROM runtime_journal_events e WHERE e.invocation_id = j.invocation_id AND e.type = 'invocation/started'
        AND CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json, '$.taskId') = 'sharp-review'
          AND json_extract(e.payload_json, '$.taskVersion') = '1' ELSE 0 END)
      AND EXISTS (SELECT 1 FROM runtime_journal_events e WHERE e.invocation_id = j.invocation_id AND e.type = 'terminal/proposed')`).all() as unknown as JournalRow[];
  for (const journal of journals) {
    try {
      const rows = database.prepare(`SELECT type, occurred_at, sequence, payload_json FROM runtime_journal_events
        WHERE invocation_id = ? AND (type IN ('invocation/started', 'invocation/completed', 'assistant/completed', 'terminal/proposed', 'tool/completed', 'context/added')
          OR sequence = (SELECT MIN(sequence) FROM runtime_journal_events WHERE invocation_id = ? AND type = 'provider/requested'))
        ORDER BY sequence`).all(journal.invocation_id, journal.invocation_id) as unknown as EventRow[];
      const report = recoverReport(journal, rows);
      if (!report) { result.skipped += 1; continue; }
      database.exec("BEGIN IMMEDIATE");
      try {
        const existing = database.prepare("SELECT id FROM review_reports WHERE invocation_id = ?").get(journal.invocation_id) as { id: string } | undefined;
        if (!existing) reports.saveReviewReport(report);
        database.prepare("INSERT INTO review_journal_imports (invocation_id, project_id, report_id) VALUES (?, ?, ?)")
          .run(journal.invocation_id, journal.project_id, existing?.id ?? report.id);
        database.exec("COMMIT");
        if (!existing) result.imported += 1;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    } catch {
      // A damaged or incomplete legacy Journal must not stop opening the editor.
      result.failed += 1;
    }
  }
  return result;
}

function recoverReport(journal: JournalRow, rows: EventRow[]): ReviewReport | null {
  const events = rows.map((row) => ({ ...row, payload: record(JSON.parse(row.payload_json)) }));
  const started = events.find((event) => event.type === "invocation/started");
  if (started?.payload.taskId !== "sharp-review" || started.payload.taskVersion !== "1" || started.payload.projectId !== journal.project_id) return null;
  const completed = events.findLast((event) => event.type === "invocation/completed");
  if (completed?.payload.status !== "succeeded") return null;
  const proposed = events.findLast((event) => event.type === "terminal/proposed" && event.sequence < completed.sequence);
  if (proposed?.payload.terminalName !== "present_review" || typeof proposed.payload.callId !== "string") return null;
  const accepted = events.find((event) => event.type === "tool/completed" && event.payload.callId === proposed.payload.callId
    && event.payload.toolName === "present_review" && event.payload.status === "ok" && event.sequence < proposed.sequence);
  if (!accepted || !array(accepted.payload.content).map(record).some((block) => block.type === "json" && record(block.value).accepted === true)) return null;
  const assistant = events.findLast((event) => event.type === "assistant/completed" && event.sequence < accepted.sequence);
  if (assistant?.payload.completeness !== "complete") return null;
  const calls = array(assistant.payload.content).map(record).filter((block) => block.type === "tool_call");
  if (calls.length !== 1 || calls[0].callId !== proposed.payload.callId || calls[0].toolName !== "present_review" || calls[0].completeness !== "complete" || calls[0].parseError) return null;
  const terminal = oldTerminalSchema.safeParse(calls[0].parsedInput);
  if (!terminal.success) return null;

  // The original first request contains the author-request source identities.
  const firstRequest = events.find((event) => event.type === "provider/requested");
  let request: z.infer<typeof requestSchema> | undefined;
  for (const message of array(firstRequest?.payload.messages).map(record)) {
    if (message.role !== "user") continue;
    for (const block of array(message.content).map(record)) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      let wrapper: Record<string, unknown>;
      try { wrapper = record(JSON.parse(block.text)); } catch { continue; }
      if (wrapper.contextKind !== "review-request" || wrapper.authority !== "current-author") continue;
      const parsed = requestSchema.safeParse(wrapper.content);
      if (parsed.success) request = parsed.data;
    }
  }
  if (!request) return null;
  const versions = new Map<string, number>();
  function collect(value: Record<string, unknown>): void {
    for (const version of array(value.sourceVersions).map(record)) {
      if (typeof version.source === "string" && typeof version.id === "string" && typeof version.revision === "number" && Number.isInteger(version.revision) && version.revision >= 0) {
        const key = `${version.source}:${version.id}`;
        if (!versions.has(key)) versions.set(key, version.revision);
      }
    }
  }
  for (const event of events.filter((event) => event.sequence < completed.sequence)) {
    if (event.type === "context/added") collect(event.payload);
    if (event.type === "tool/completed" && event.payload.status === "ok") {
      for (const block of array(event.payload.content).map(record)) if (block.type === "json") collect(record(block.value));
    }
  }
  const contextDocuments = new Map(request.documents.map(({ id, revision }) => [id, revision]));
  for (const [key, revision] of versions) if (key.startsWith("manuscript:")) contextDocuments.set(key.slice("manuscript:".length), revision);
  const provider = record(assistant.payload.provider);
  return reviewReportSchema.parse({
    id: `legacy:${journal.invocation_id}`, projectId: journal.project_id,
    title: `尖锐审查 · ${completed.occurred_at.slice(0, 10)}`, content: terminal.data.content, createdAt: completed.occurred_at,
    source: {
      capturedAt: journal.created_at, scope: request.scope, documents: request.documents,
      contextDocuments: [...contextDocuments].map(([id, revision]) => ({ id, revision })),
      structureRevision: versions.get(`project-structure:${journal.project_id}`),
      storyInfoRevision: versions.get(`story-info:${journal.project_id}`),
      memoryGeneration: versions.get(`project-memory-directory:${journal.project_id}`)
    },
    provenance: { invocationId: journal.invocation_id, taskVersion: "1", promptVersion: "1", schemaVersion: "1/1", importedFromJournal: true,
      ...(typeof provider.provider === "string" && provider.provider ? { provider: provider.provider } : {}),
      ...(typeof provider.model === "string" && provider.model ? { model: provider.model } : {}) }
  });
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
