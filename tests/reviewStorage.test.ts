import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewReport } from "../src/domain/reviewReport";
import { MemoryStore } from "../src/storage/MemoryStore";
import { SqliteStore } from "../src/storage/SqliteStore";
import { importLegacyReviews } from "../src/storage/importLegacyReviews";
import type { Store } from "../src/storage/Store";

const folders: string[] = [];
function tempPath(): string {
  const folder = mkdtempSync(join(tmpdir(), "hobbes-review-storage-"));
  folders.push(folder);
  return join(folder, "project.sqlite");
}
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

function report(projectId: string, id = "session-1"): ReviewReport {
  return {
    id, projectId, title: "车铃没有改变他的选择", content: "车铃带回了过去，却没有改变当下的行动。\n\n这正是最值得重新考虑的地方。",
    createdAt: "2026-09-13T10:00:00.000Z",
    source: { capturedAt: "2026-09-13T09:00:00.000Z", scope: "full", structureRevision: 3, storyInfoRevision: 2, memoryGeneration: 4,
      documents: [{ id: "old-chapter", title: "旧标题", revision: 6 }], contextDocuments: [{ id: "old-chapter", revision: 6 }] },
    provenance: { invocationId: `invocation-${id}`, taskVersion: "2", provider: "fake", model: "synthetic" }
  };
}

for (const adapter of ["memory", "sqlite"] as const) describe(`${adapter} review report storage`, () => {
  it("persists independently of author data, isolates projects, and makes identical retries idempotent", () => {
    const store: Store = adapter === "memory" ? new MemoryStore() : new SqliteStore(tempPath(), { seed: true });
    try {
      const project = store.openProject();
      const other = store.createProject({ template: "single", projectTitle: "Other" });
      const before = store.getProject(project.project.id);
      const input = report(project.project.id);
      expect(store.saveReviewReport(input)).toEqual(input);
      expect(store.saveReviewReport(input)).toEqual(input);
      input.content = "外部改动";
      expect(store.getReviewReport(project.project.id, input.id)?.content).not.toBe(input.content);
      expect(store.getProject(project.project.id)).toEqual(before);
      expect(store.listReviewReports(project.project.id)).toHaveLength(1);
      expect(store.getReviewReport(other.project.id, input.id)).toBeNull();
      expect(store.deleteReviewReport(other.project.id, input.id)).toBe(false);
      expect(() => store.saveReviewReport(input)).toThrow("collision");
      expect(() => store.saveReviewReport({ ...report(project.project.id, "second"), provenance: report(project.project.id).provenance })).toThrow();
      expect(store.deleteReviewReport(project.project.id, input.id)).toBe(true);
      expect(store.listReviewReports(project.project.id)).toEqual([]);
      expect(store.getProject(project.project.id)).toEqual(before);
    } finally { store.close(); }
  });
});

it("keeps report content and original source after restart and Journal expiry", async () => {
  const path = tempPath();
  let store = new SqliteStore(path, { seed: true });
  const projectId = store.openProject().project.id;
  const input = report(projectId);
  store.saveReviewReport(input);
  await store.deleteExpiredJournals(new Date("2099-01-01"));
  store.close();
  store = new SqliteStore(path);
  expect(store.getReviewReport(projectId, input.id)).toEqual(input);
  store.close();
});

function downgradeToV11(path: string): void {
  const database = new DatabaseSync(path);
  database.exec(`DROP TRIGGER memory_content_time; DROP TABLE chat_terms; DROP TABLE chat_traces; DROP TABLE chat_index; DROP TABLE chat_turns; DROP TABLE chat_views; DROP TABLE chat_documents; DROP TABLE chat_edits;
    DROP TABLE semantic_settings; DROP TABLE library_vectors; DROP TABLE library_books; DROP TABLE character_reports;
    DROP TABLE author_profiles; DROP TABLE writing_sessions; DROP TABLE writing_groups; DROP TABLE writing_batches;`);
  database.exec("ALTER TABLE project_cruise_task_state DROP COLUMN baseline_json;");
  database.exec("ALTER TABLE project_memory_files DROP COLUMN claims_json;");
  database.exec("ALTER TABLE projects DROP COLUMN deleted_at; DROP TABLE writing_activity; DROP VIEW model_context_items; DROP VIEW model_usage_daily; DROP INDEX runtime_model_requests;");
  for (const column of ["cache_read_tokens", "cache_write_tokens", "reasoning_tokens", "provider_requests", "request_kind", "first_content_ms"]) {
    database.exec("ALTER TABLE runtime_audit_events DROP COLUMN " + column);
  }
  database.exec("DROP TABLE story_graphs; DROP TABLE reader_state; DROP TABLE review_journal_imports; DROP TABLE review_reports; DELETE FROM migrations WHERE version >= 12; PRAGMA user_version = 11;");
  database.close();
}

it("backs up V11 before the additive upgrade and preserves valid Memory above the retired limits", () => {
  const path = tempPath();
  let store = new SqliteStore(path, { seed: true });
  const projectId = store.openProject().project.id;
  const before = store.getProject(projectId);
  store.close();
  downgradeToV11(path);
  const database = new DatabaseSync(path);
  database.prepare("UPDATE project_memory_files SET content = ?, byte_length = ? WHERE project_id = ? AND path = 'MEMORY.md'").run("x".repeat(12_000), 12_000, projectId);
  for (let index = 0; index < 70; index += 1) database.prepare(`INSERT INTO project_memory_files
    (project_id,path,content,byte_length,revision,status,created_at,updated_at) VALUES (?, ?, ?, ?, 1, 'active', 'then', 'then')`)
    .run(projectId, `topic-${index}.md`, "x".repeat(5000), 5000);
  database.prepare("UPDATE project_memory_files SET content = ?, byte_length = ? WHERE project_id = ? AND path = 'topic-0.md'").run("x".repeat(60_000), 60_000, projectId);
  database.close();
  store = new SqliteStore(path);
  expect(store.getMemoryDirectory(projectId).files).toHaveLength(71);
  expect(store.getProject(projectId).documents).toEqual(before.documents);
  expect(store.getProject(projectId).storyInfo).toEqual(before.storyInfo);
  store.close();
  const check = new DatabaseSync(path, { readOnly: true });
  expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: 26 });
  expect(check.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
  check.close();
  const backupName = readdirSync(join(path, "..")).find((name) => name.endsWith("pre-v12.sqlite"));
  expect(backupName).toBeTruthy();
  const backup = new DatabaseSync(`${path}.pre-v12.sqlite`, { readOnly: true });
  expect(backup.prepare("PRAGMA user_version").get()).toEqual({ user_version: 11 });
  expect(backup.prepare("SELECT COUNT(*) AS count FROM project_memory_files").get()).toEqual({ count: 71 });
  backup.close();
});

function addLegacyJournal(database: DatabaseSync, projectId: string, invocationId: string, status = "succeeded", taskVersion = "1"): void {
  database.prepare("INSERT INTO runtime_journals VALUES (?, ?, ?, ?)").run(invocationId, projectId, "2026-09-13T09:00:00.000Z", "2026-09-20T09:00:00.000Z");
  const terminal = { type: "tool_call", callId: "terminal", toolName: "present_review", completeness: "complete", parsedInput: { content: "旧评论的第一段。\n\n旧评论的第二段。" }, rawInput: "not imported" };
  const payloads = [
    ["invocation/started", { taskId: "sharp-review", taskVersion, projectId }],
    ["context/added", { sourceVersions: [{ source: "story-info", id: projectId, revision: 2 }] }],
    ["provider/requested", { messages: [{ role: "system", content: [{ type: "text", text: "SYSTEM SECRET" }] }, { role: "user", content: [{ type: "text", text: JSON.stringify({ contextKind: "review-request", authority: "current-author", content: { scope: "full", documents: [{ id: "old", title: "当时的标题", revision: 6 }], focus: "author raw focus" } }) }] }] }],
    ["tool/completed", { toolName: "read_full_manuscript", status: "ok", content: [{ type: "json", value: { sourceVersions: [{ source: "project-structure", id: projectId, revision: 3 }, { source: "manuscript", id: "old", revision: 6 }], items: ["RAW NOVEL"] } }] }],
    ["assistant/completed", { role: "assistant", completeness: "complete", content: [{ type: "reasoning", value: "SECRET REASONING" }, terminal], provider: { provider: "fake", model: "synthetic" } }],
    ["tool/completed", { role: "tool", callId: "terminal", toolName: "present_review", status: "ok", content: [{ type: "json", value: { accepted: true } }] }],
    ["terminal/proposed", { callId: "terminal", terminalName: "present_review" }],
    ["invocation/completed", { status }]
  ];
  payloads.forEach(([type, payload], index) => database.prepare("INSERT INTO runtime_journal_events VALUES (?, ?, ?, 1, ?, ?, ?)")
    .run(`${invocationId}:${index}`, invocationId, index + 1, "2026-09-13T10:00:00.000Z", type as string, JSON.stringify(payload)));
}

it("imports only successfully completed legacy reviews once, retaining known old sources and excluding reasoning", () => {
  const path = tempPath();
  let store = new SqliteStore(path, { seed: true });
  const projectId = store.openProject().project.id;
  const before = store.getProject(projectId);
  store.close();
  downgradeToV11(path);
  const database = new DatabaseSync(path);
  addLegacyJournal(database, projectId, "old-success");
  addLegacyJournal(database, projectId, "old-cancelled", "cancelled");
  addLegacyJournal(database, projectId, "future-version", "succeeded", "2");
  database.close();
  store = new SqliteStore(path);
  const reports = store.listReviewReports(projectId);
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({ id: "legacy:old-success", title: "尖锐审查 · 2026-09-13", content: "旧评论的第一段。\n\n旧评论的第二段。", source: { structureRevision: 3, storyInfoRevision: 2, documents: [{ id: "old", title: "当时的标题", revision: 6 }] } });
  expect(reports[0].source.memoryGeneration).toBeUndefined();
  expect(JSON.stringify(reports)).not.toMatch(/SECRET|RAW NOVEL|author raw focus|not imported/);
  expect(store.getProject(projectId)).toEqual(before);
  store.close();
  store = new SqliteStore(path);
  expect(store.listReviewReports(projectId)).toHaveLength(1);
  store.deleteReviewReport(projectId, reports[0].id);
  store.close();
  store = new SqliteStore(path);
  expect(store.listReviewReports(projectId)).toEqual([]);
  store.close();
});

it("skips malformed legacy Journals without blocking report storage or future writes", () => {
  const path = tempPath();
  const store = new SqliteStore(path, { seed: true });
  const projectId = store.openProject().project.id;
  store.close();
  const database = new DatabaseSync(path);
  addLegacyJournal(database, projectId, "corrupt");
  database.prepare("UPDATE runtime_journal_events SET payload_json = '{broken' WHERE invocation_id = ? AND type = 'assistant/completed'").run("corrupt");
  expect(importLegacyReviews(database)).toEqual({ imported: 0, skipped: 0, failed: 1 });
  database.close();
  const reopened = new SqliteStore(path);
  expect(reopened.saveReviewReport(report(projectId))).toMatchObject({ projectId });
  reopened.close();
});

it("rolls back the V12 migration and retains the V11 backup if integrity validation fails", () => {
  const path = tempPath();
  const store = new SqliteStore(path, { seed: true });
  store.close();
  downgradeToV11(path);
  const database = new DatabaseSync(path);
  database.prepare("UPDATE project_memory_files SET byte_length = ? WHERE path = 'MEMORY.md'").run(40_000);
  database.close();
  expect(() => new SqliteStore(path)).toThrow("invalid Memory directory");
  const after = new DatabaseSync(path, { readOnly: true });
  expect(after.prepare("PRAGMA user_version").get()).toEqual({ user_version: 11 });
  expect(after.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'review_reports'").get()).toBeUndefined();
  after.close();
  const backup = new DatabaseSync(`${path}.pre-v12.sqlite`, { readOnly: true });
  expect(backup.prepare("PRAGMA user_version").get()).toEqual({ user_version: 11 });
  backup.close();
});

it("does not import incomplete, mixed, unaccepted terminals or reviews missing the original scope", () => {
  const path = tempPath();
  const store = new SqliteStore(path, { seed: true });
  const projectId = store.openProject().project.id;
  store.close();
  const database = new DatabaseSync(path);
  for (const id of ["incomplete", "mixed", "unaccepted", "no-scope"]) addLegacyJournal(database, projectId, id);
  database.prepare("UPDATE runtime_journal_events SET payload_json = json_set(payload_json, '$.completeness', 'incomplete') WHERE invocation_id = ? AND type = 'assistant/completed'").run("incomplete");
  database.prepare("UPDATE runtime_journal_events SET payload_json = json_insert(payload_json, '$.content[#]', json(?)) WHERE invocation_id = ? AND type = 'assistant/completed'").run(JSON.stringify({ type: "tool_call", callId: "other", toolName: "read_full_manuscript", completeness: "complete" }), "mixed");
  database.prepare("UPDATE runtime_journal_events SET payload_json = json_set(payload_json, '$.content[0].value.accepted', json('false')) WHERE invocation_id = ? AND type = 'tool/completed' AND json_extract(payload_json, '$.toolName') = 'present_review'").run("unaccepted");
  database.prepare("UPDATE runtime_journal_events SET payload_json = '{}' WHERE invocation_id = ? AND type = 'provider/requested'").run("no-scope");
  expect(importLegacyReviews(database)).toEqual({ imported: 0, skipped: 4, failed: 0 });
  expect(database.prepare("SELECT COUNT(*) AS count FROM review_reports").get()).toEqual({ count: 0 });
  database.close();
});
