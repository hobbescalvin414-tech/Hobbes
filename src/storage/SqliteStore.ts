import { recordEdit } from "./chatEdits";
import { importLegacyReviews } from "./importLegacyReviews";
import type { ReviewReport } from "../domain/reviewReport";
import { SqliteReviewReportStore } from "./SqliteReviewReportStore";
import { SqliteStoryStore } from "./StoryStore";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { untitled, type NewProject, type TrashedProject } from "../domain/project";
import type { Annotation, AuthorTag, TagDraft, TrashedAnnotation } from "../domain/annotation";
import { emptyDocumentContent, getDocumentText, type Document, type DocumentContent, type DocumentRecovery, type TrashedDocument } from "../domain/document";
import type { Project, ProjectData, ProjectStructureResult, ProjectSummary } from "../domain/project";
import type { StoryInfo } from "../domain/storyInfo";
import type { EditorPreferences } from "../domain/preferences";
import { localDay, writingScore, type WritingDay } from "../domain/writingActivity";
import { countManuscriptWords } from "../domain/wordCount";
import type { InvocationRecord } from "../domain/invocation";
import { EMPTY_MEMORY_INDEX, memoryByteLength, type CommitMemoryChangesInput, type MemoryCommitResult, type MemoryDirectorySnapshot } from "../domain/memoryFiles";
import { runSqliteMigrations } from "./SqliteMigrations";
import {
  annotationFromRow,
  documentContentFromRow,
  documentFromRow,
  documentRecoveryFromRow,
  invocationFromRow,
  projectFromRow,
  storyInfoFromRow,
  type AnnotationRow,
  type DocumentRow,
  type DocumentRecoveryRow,
  type InvocationRow,
  type ProjectRow,
  type StoryInfoRow
} from "./SqliteRows";
import { SqliteRuntimePersistence } from "./SqliteRuntimePersistence";
import { SqliteMemoryFileStore } from "./SqliteMemoryFileStore";
import { DocumentRevisionConflict, type Store } from "./Store";
import type { ContentRef, RuntimeAuditEvent, RuntimePersistence } from "../runtime/persistence";
import type { ExecutionJournalEvent } from "../runtime/types";
import type { CruiseMode, CruiseSettings, CruiseState, CruiseStatus, CruiseTaskState } from "../domain/cruise";

// Older projects can have a separate local name. Prefer the author's novel title.
const projectRows = `
  SELECT p.id, COALESCE(NULLIF(trim(s.title), ''), NULLIF(p.title, '未命名项目'), '${untitled}') AS title,
         p.manuscript_mode, p.structure_revision, p.created_at, p.updated_at, p.deleted_at
  FROM projects p JOIN project_story_info s ON s.project_id = p.id
`;

export class SqliteStore implements Store, RuntimePersistence {
  readonly story: SqliteStoryStore;
  get db() { return this.database; }
  private readonly database: DatabaseSync;
  private readonly reviewReports: SqliteReviewReportStore;
  private readonly runtime: SqliteRuntimePersistence;
  private readonly memoryFiles: SqliteMemoryFileStore;

  constructor(path: string, options: { seed?: boolean } = {}) {
    mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.story = new SqliteStoryStore(this.database);
    this.reviewReports = new SqliteReviewReportStore(this.database);
    this.runtime = new SqliteRuntimePersistence(this.database);
    this.memoryFiles = new SqliteMemoryFileStore(this.database);
    this.database.exec("PRAGMA foreign_keys = ON;");
    try {
      runSqliteMigrations(this.database, path);
      this.memoryFiles.ensureProjects();
      if (options.seed) this.seed();
      try { importLegacyReviews(this.database); } catch { /* Legacy report recovery cannot block writing. */ }
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  writingActivity(): WritingDay[] {
    this.updateWritingScores(localDay(new Date()), true);
    return this.database.prepare(`
      SELECT day, sum(score) AS score FROM writing_activity
      GROUP BY day HAVING sum(score) > 0 ORDER BY day DESC LIMIT 371
    `).all() as WritingDay[];
  }

  // Compare only on the project list or at day rollover, never on every autosave.
  private updateWritingScores(day: string, includeToday = false) {
    const rows = this.database.prepare(`
      SELECT a.day, a.document_id, a.baseline, d.content_json
      FROM writing_activity a JOIN documents d ON d.id = a.document_id
      WHERE a.baseline IS NOT NULL AND a.day ${includeToday ? "<=" : "<"} ?
    `).all(day);
    if (!rows.length) return;
    const update = this.database.prepare(`
      UPDATE writing_activity SET score = ?, baseline = CASE WHEN day = ? THEN baseline END
      WHERE day = ? AND document_id = ?
    `);
    for (const row of rows) {
      const score = writingScore(JSON.parse(row.baseline as string), JSON.parse(row.content_json as string));
      update.run(score, day, row.day, row.document_id);
    }
  }

  listProjects(): ProjectSummary[] {
    const rows = this.database.prepare(`${projectRows} WHERE p.deleted_at IS NULL ORDER BY p.updated_at DESC, p.id`).all() as unknown as ProjectRow[];
    return rows.map((row) => {
      const documents = this.activeDocuments(row.id);
      return {
        id: row.id,
        projectTitle: row.title,
        manuscriptMode: row.manuscript_mode,
        wordCount: documents.reduce((total, document) => {
          const content = documentContentFromRow(document);
          return total + countManuscriptWords(getDocumentText(content));
        }, 0),
        updatedAt: row.updated_at
      };
    });
  }

  listTrashedProjects(): TrashedProject[] {
    return this.database.prepare(`
      SELECT id, title AS projectTitle, deleted_at AS deletedAt FROM (${projectRows})
      WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC
    `).all() as TrashedProject[];
  }

  renameProject(projectId: string, title: string): void {
    const story = this.storyInfo(projectId);
    if (story.title !== title) {
      this.updateStoryInfo({ projectId, title, description: story.description, expectedRevision: story.revision });
    }
  }

  trashProject(projectId: string): void {
    this.transaction(() => {
      this.database.prepare("UPDATE projects SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL")
        .run(new Date().toISOString(), projectId);
      this.database.prepare("UPDATE device_preferences SET last_project_id = NULL WHERE last_project_id = ?").run(projectId);
    });
  }

  restoreProject(projectId: string): void {
    this.database.prepare("UPDATE projects SET deleted_at = NULL WHERE id = ?").run(projectId);
  }

  deleteProject(projectId: string): void {
    this.transaction(() => {
      this.updateWritingScores(localDay(new Date()), true);
      const result = this.database.prepare("DELETE FROM projects WHERE id = ? AND deleted_at IS NOT NULL").run(projectId);
      if (!result.changes) throw new Error("作品不在回收站");
      this.database.exec("UPDATE writing_activity SET baseline = NULL WHERE document_id IS NULL AND baseline IS NOT NULL");
    });
  }

  getProject(projectId: string): ProjectData {
    const structure = this.structureResult(projectId);
    const annotationRows = this.database
      .prepare(`SELECT annotations.* FROM annotations
                JOIN documents ON documents.id = annotations.document_id
                WHERE annotations.project_id = ? AND annotations.status = 'active' AND documents.status = 'active'
                ORDER BY annotations.created_at`)
      .all(projectId) as unknown as AnnotationRow[];
    return {
      ...structure,
      storyInfo: storyInfoFromRow(this.storyInfo(projectId)),
      annotations: annotationRows.map(annotationFromRow),
      memory: this.safeMemoryDirectory(projectId, structure.project.updatedAt)
    };
  }

  createProject(input: NewProject): ProjectData {
    const projectId = randomUUID();
    const now = new Date().toISOString();
    this.transaction(() => {
      this.database.prepare(
        `INSERT INTO projects
         (id, title, manuscript_mode, structure_revision, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`
      ).run(projectId, input.projectTitle || untitled, input.template, now, now);
      this.database.prepare(
        "INSERT INTO project_story_info (project_id, title, description, revision, updated_at) VALUES (?, ?, '', 1, ?)"
      ).run(projectId, input.projectTitle, now);
      const insert = this.database.prepare(
        `INSERT INTO documents
         (id, project_id, kind, title, order_index, content_json, revision, updated_at)
         VALUES (?, ?, 'chapter', ?, ?, ?, 1, ?)`
      );
      const documents = input.documents ?? [{ title: "", content: emptyDocumentContent() }];
      documents.forEach(({ title, content }, order) => {
        insert.run(randomUUID(), projectId, title, order, JSON.stringify(content), now);
      });
      this.database.prepare("INSERT INTO project_memory_state (project_id, generation) VALUES (?, 0)").run(projectId);
      this.memoryFiles.initializeProject(projectId, now);
      this.database.prepare("INSERT INTO project_cruise_settings (project_id, mode, updated_at) VALUES (?, 'off', ?)").run(projectId, now);
      this.database.prepare("INSERT INTO project_cruise_state (project_id, last_status, session_run_count) VALUES (?, 'disabled', 0)").run(projectId);
    });
    return this.getProject(projectId);
  }

  createDocument(input: { projectId: string; afterDocumentId: string; expectedStructureRevision: number }): ProjectStructureResult {
    this.transaction(() => {
      const project = this.structureProject(input.projectId, input.expectedStructureRevision);
      if (project.manuscriptMode === "single") throw new Error("Single-manuscript projects cannot create chapters");
      const after = this.database.prepare("SELECT order_index FROM documents WHERE id = ? AND project_id = ? AND status = 'active'")
        .get(input.afterDocumentId, input.projectId) as { order_index: number } | undefined;
      if (!after) throw new Error("Document not found in project");
      this.database.prepare(
        "UPDATE documents SET order_index = -order_index - 1 WHERE project_id = ? AND status = 'active' AND order_index > ?"
      ).run(input.projectId, after.order_index);
      this.database.prepare(
        "UPDATE documents SET order_index = -order_index WHERE project_id = ? AND status = 'active' AND order_index < 0"
      ).run(input.projectId);
      const now = new Date().toISOString();
      this.database.prepare(
        `INSERT INTO documents
         (id, project_id, kind, title, order_index, content_json, revision, updated_at)
         VALUES (?, ?, 'chapter', '', ?, ?, 1, ?)`
      ).run(randomUUID(), input.projectId, after.order_index + 1, JSON.stringify(emptyDocumentContent()), now);
      this.database.prepare(
        "UPDATE projects SET structure_revision = structure_revision + 1, updated_at = ? WHERE id = ?"
      ).run(now, input.projectId);
    });
    return this.structureResult(input.projectId);
  }

  renameDocument(input: { projectId: string; documentId: string; title: string; expectedStructureRevision: number }): ProjectStructureResult {
    this.transaction(() => {
      this.structureProject(input.projectId, input.expectedStructureRevision);
      const row = this.database.prepare("SELECT title FROM documents WHERE id = ? AND project_id = ? AND status = 'active'")
        .get(input.documentId, input.projectId) as { title: string } | undefined;
      if (!row) throw new Error("Document not found in project");
      if (row.title !== input.title) {
        const now = new Date().toISOString();
        this.database.prepare("UPDATE documents SET title = ? WHERE id = ?").run(input.title, input.documentId);
        this.database.prepare(
          "UPDATE projects SET structure_revision = structure_revision + 1, updated_at = ? WHERE id = ?"
        ).run(now, input.projectId);
      }
    });
    return this.structureResult(input.projectId);
  }

  listTrashedDocuments(projectId: string): TrashedDocument[] {
    this.assertProject(projectId);
    const rows = this.database
      .prepare("SELECT * FROM documents WHERE project_id = ? AND status = 'trashed' ORDER BY deleted_at DESC, id")
      .all(projectId) as unknown as DocumentRow[];
    return rows.map((row) => ({ ...documentFromRow(row), deletedAt: row.deleted_at! }));
  }

  moveDocumentToTrash(input: { projectId: string; documentId: string; expectedStructureRevision: number }): ProjectStructureResult {
    this.transaction(() => {
      const project = this.structureProject(input.projectId, input.expectedStructureRevision);
      if (project.manuscriptMode === "single") throw new Error("Single-manuscript projects cannot trash their document");
      const document = this.database
        .prepare("SELECT id FROM documents WHERE id = ? AND project_id = ? AND status = 'active'")
        .get(input.documentId, input.projectId) as { id: string } | undefined;
      if (!document) throw new Error("Active document not found in project");
      const activeCount = Number(this.database
        .prepare("SELECT COUNT(*) AS count FROM documents WHERE project_id = ? AND status = 'active'")
        .get(input.projectId)?.count ?? 0);
      if (activeCount <= 1) throw new Error("A chapter project must keep at least one active document");
      if (this.database.prepare("SELECT 1 FROM document_recovery WHERE document_id = ?").get(input.documentId)) {
        throw new Error("Document has unresolved recovery");
      }
      const now = new Date().toISOString();
      this.database.prepare("UPDATE documents SET status = 'trashed', deleted_at = ? WHERE id = ?")
        .run(now, input.documentId);
      this.database.prepare(
        "UPDATE projects SET structure_revision = structure_revision + 1, updated_at = ? WHERE id = ?"
      ).run(now, input.projectId);
    });
    return this.structureResult(input.projectId);
  }

  restoreDocument(input: { projectId: string; documentId: string; expectedStructureRevision: number }): ProjectStructureResult {
    this.transaction(() => {
      this.structureProject(input.projectId, input.expectedStructureRevision);
      const document = this.database
        .prepare("SELECT order_index FROM documents WHERE id = ? AND project_id = ? AND status = 'trashed'")
        .get(input.documentId, input.projectId) as { order_index: number } | undefined;
      if (!document) throw new Error("Trashed document not found in project");
      const occupied = this.database
        .prepare("SELECT 1 FROM documents WHERE project_id = ? AND status = 'active' AND order_index = ?")
        .get(input.projectId, document.order_index);
      if (occupied) {
        this.database.prepare(
          "UPDATE documents SET order_index = -order_index - 1 WHERE project_id = ? AND status = 'active' AND order_index >= ?"
        ).run(input.projectId, document.order_index);
        this.database.prepare(
          "UPDATE documents SET order_index = -order_index WHERE project_id = ? AND status = 'active' AND order_index < 0"
        ).run(input.projectId);
      }
      const now = new Date().toISOString();
      this.database.prepare("UPDATE documents SET status = 'active', deleted_at = NULL WHERE id = ?")
        .run(input.documentId);
      this.database.prepare(
        "UPDATE projects SET structure_revision = structure_revision + 1, updated_at = ? WHERE id = ?"
      ).run(now, input.projectId);
    });
    return this.structureResult(input.projectId);
  }

  updateStoryInfo(input: { projectId: string; title: string; description: string; expectedRevision: number }): StoryInfo {
    const now = new Date().toISOString();
    this.transaction(() => {
      this.assertProject(input.projectId);
      const result = this.database.prepare(
        `UPDATE project_story_info
         SET title = ?, description = ?, revision = revision + 1, updated_at = ?
         WHERE project_id = ? AND revision = ?`
      ).run(input.title, input.description, now, input.projectId, input.expectedRevision);
      if (result.changes !== 1) throw new Error("Story info revision conflict");
      this.database.prepare("UPDATE projects SET title = ?, updated_at = ? WHERE id = ?")
        .run(input.title || untitled, now, input.projectId);
    });
    return storyInfoFromRow(this.storyInfo(input.projectId));
  }

  getEditorPreferences(): EditorPreferences {
    const row = this.database.prepare("SELECT * FROM device_preferences WHERE singleton_id = 1").get() as {
      font: EditorPreferences["font"];
      font_size: EditorPreferences["fontSize"];
      line_height: EditorPreferences["lineHeight"];
      manuscript_width: EditorPreferences["width"];
    } | undefined;
    if (!row) throw new Error("Editor preferences not found");
    return { font: row.font, fontSize: row.font_size, lineHeight: row.line_height, width: row.manuscript_width };
  }

  updateEditorPreferences(value: EditorPreferences): EditorPreferences {
    this.database.prepare(
      `UPDATE device_preferences
       SET font = ?, font_size = ?, line_height = ?, manuscript_width = ?, updated_at = ?
       WHERE singleton_id = 1`
    ).run(value.font, value.fontSize, value.lineHeight, value.width, new Date().toISOString());
    return this.getEditorPreferences();
  }

  getLastOpenedProjectId(): string | null {
    const row = this.database.prepare("SELECT last_project_id FROM device_preferences WHERE singleton_id = 1").get() as {
      last_project_id: string | null;
    } | undefined;
    return row?.last_project_id ?? null;
  }

  setLastOpenedProjectId(projectId: string): void {
    this.assertProject(projectId);
    this.database.prepare(
      "UPDATE device_preferences SET last_project_id = ?, updated_at = ? WHERE singleton_id = 1"
    ).run(projectId, new Date().toISOString());
  }

  openProject(): ProjectData {
    const projectRow = this.database.prepare("SELECT * FROM projects WHERE deleted_at IS NULL ORDER BY created_at, id LIMIT 1").get() as ProjectRow | undefined;
    if (!projectRow) {
      throw new Error("Project not found");
    }
    return this.getProject(projectRow.id);
  }

  getDocument(id: string): Document | null {
    const row = this.database.prepare("SELECT * FROM documents WHERE id = ? AND status = 'active' AND EXISTS (SELECT 1 FROM projects WHERE id = documents.project_id AND deleted_at IS NULL)").get(id) as DocumentRow | undefined;
    return row ? documentFromRow(row) : null;
  }

  saveDocument(id: string, content: DocumentContent, expectedRevision: number): Document {
    const savedAt = new Date();
    const now = savedAt.toISOString();
    const day = localDay(savedAt);
    const json = JSON.stringify(content);
    return this.transaction(() => {
      this.updateWritingScores(day);
      this.database.prepare(`
        INSERT INTO writing_activity (day, document_id, baseline)
        SELECT ?, id, content_json FROM documents
        WHERE id = ? AND NOT EXISTS (SELECT 1 FROM writing_activity WHERE day = ? AND document_id = ?)
      `).run(day, id, day, id);
      const previous = this.database.prepare("SELECT 1 FROM chat_turns t JOIN documents d ON d.project_id=t.project_id WHERE d.id=? LIMIT 1").get(id)
        ? this.getDocument(id) : undefined;
      const row = this.database.prepare(
        `UPDATE documents SET content_json = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ? AND status = 'active'
         AND EXISTS (SELECT 1 FROM projects WHERE id = documents.project_id AND deleted_at IS NULL) RETURNING *`
      ).get(json, now, id, expectedRevision) as DocumentRow | undefined;
      if (!row) {
        const current = this.getDocument(id);
        if (!current) throw new Error("Document not found");
        throw new DocumentRevisionConflict(expectedRevision, current);
      }
      this.database.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, row.project_id);
      const saved = documentFromRow(row);
      if (previous) {
        try { recordEdit(this.database,previous,saved); } catch { /* Missing revisions are reported as unknown. */ }
      }
      return saved;
    });
  }

  getDocumentRecovery(documentId: string): DocumentRecovery | null {
    const row = this.database.prepare("SELECT * FROM document_recovery WHERE document_id = ?").get(documentId) as DocumentRecoveryRow | undefined;
    return row ? documentRecoveryFromRow(row) : null;
  }

  recoveryDocumentIds(projectId: string): string[] {
    return this.database.prepare(`SELECT r.document_id FROM document_recovery r
      JOIN documents d ON d.id = r.document_id
      WHERE d.project_id = ? AND d.status = 'active'`).all(projectId).map((row) => row.document_id as string);
  }

  saveDocumentRecovery(documentId: string, baseRevision: number, content: DocumentContent): DocumentRecovery {
    const updatedAt = new Date().toISOString();
    const result = this.database.prepare(
      `INSERT INTO document_recovery (document_id, base_revision, content_json, updated_at)
       SELECT id, ?, ?, ? FROM documents WHERE id = ? AND status = 'active'
       ON CONFLICT(document_id) DO UPDATE SET base_revision = excluded.base_revision, content_json = excluded.content_json, updated_at = excluded.updated_at`
    ).run(baseRevision, JSON.stringify(content), updatedAt, documentId);
    if (result.changes !== 1) throw new Error("Document not found");
    return { documentId, baseRevision, content: structuredClone(content), updatedAt };
  }

  deleteDocumentRecovery(documentId: string): void {
    this.database.prepare("DELETE FROM document_recovery WHERE document_id = ?").run(documentId);
  }

  listAnnotations(documentId: string): Annotation[] {
    const rows = this.database
      .prepare(`SELECT annotations.* FROM annotations
                JOIN documents ON documents.id = annotations.document_id
                WHERE annotations.document_id = ? AND annotations.status = 'active' AND documents.status = 'active'
                ORDER BY annotations.created_at`)
      .all(documentId) as unknown as AnnotationRow[];
    return rows.map(annotationFromRow);
  }

  saveTag(projectId: string, draft: TagDraft): AuthorTag {
    return this.saveAnnotation(projectId, draft, "author-note") as AuthorTag;
  }

  updateAnnotation(projectId: string, id: string, text: string): Annotation {
    const row = this.database.prepare(
      `UPDATE annotations SET text = ?
       WHERE id = ? AND project_id = ? AND status = 'active'
         AND EXISTS (SELECT 1 FROM documents WHERE documents.id = annotations.document_id AND documents.status = 'active')
       RETURNING *`
    ).get(text, id, projectId) as AnnotationRow | undefined;
    if (!row) throw new Error("批注已移除。");
    return annotationFromRow(row);
  }

  deleteAnnotation(projectId: string, id: string): boolean {
    this.assertProject(projectId);
    return this.database.prepare(
      `UPDATE annotations
       SET status = 'trashed', deleted_at = ?
       WHERE id = ? AND project_id = ? AND status = 'active'
         AND EXISTS (
           SELECT 1 FROM documents
           WHERE documents.id = annotations.document_id AND documents.status = 'active'
         )`
    ).run(new Date().toISOString(), id, projectId).changes === 1;
  }

  listTrashedAnnotations(projectId: string): TrashedAnnotation[] {
    this.assertProject(projectId);
    const rows = this.database
      .prepare("SELECT * FROM annotations WHERE project_id = ? AND status = 'trashed' ORDER BY deleted_at DESC, id")
      .all(projectId) as unknown as AnnotationRow[];
    return rows.map((row) => ({ ...annotationFromRow(row), deletedAt: row.deleted_at! }));
  }

  restoreAnnotation(projectId: string, id: string): Annotation {
    this.assertProject(projectId);
    const row = this.database.prepare(
      `SELECT annotations.* FROM annotations
       JOIN documents ON documents.id = annotations.document_id
       WHERE annotations.id = ? AND annotations.project_id = ?
         AND annotations.status = 'trashed' AND documents.status = 'active'`
    ).get(id, projectId) as AnnotationRow | undefined;
    if (!row) throw new Error("Trashed annotation not found in an active document");
    this.database.prepare("UPDATE annotations SET status = 'active', deleted_at = NULL WHERE id = ?").run(id);
    return annotationFromRow({ ...row, status: "active", deleted_at: null });
  }

  getMemoryDirectory(projectId: string): MemoryDirectorySnapshot {
    return this.memoryFiles.getMemoryDirectory(projectId);
  }

  private safeMemoryDirectory(projectId: string, updatedAt: string): MemoryDirectorySnapshot {
    try {
      return this.getMemoryDirectory(projectId);
    } catch {
      return {
        generation: 1,
        files: [{
          path: "MEMORY.md",
          content: EMPTY_MEMORY_INDEX,
          byteLength: memoryByteLength(EMPTY_MEMORY_INDEX),
          revision: 1,
          createdAt: updatedAt,
          updatedAt
        }]
      };
    }
  }

  commitMemoryChanges(input: CommitMemoryChangesInput): MemoryCommitResult {
    return this.memoryFiles.commitMemoryChanges(input);
  }

  getCruiseSettings(projectId: string): CruiseSettings {
    this.assertProject(projectId);
    const row = this.database.prepare("SELECT mode, interval_minutes, confirmed_at, updated_at FROM project_cruise_settings WHERE project_id = ?").get(projectId) as { mode: CruiseMode; interval_minutes: number; confirmed_at: string | null; updated_at: string } | undefined;
    if (!row) throw new Error("Cruise settings not found");
    return { projectId, mode: row.mode, intervalMinutes: row.interval_minutes, confirmedAt: row.confirmed_at ?? undefined, updatedAt: row.updated_at };
  }

  updateCruiseSettings(projectId: string, mode: CruiseMode, confirmed = false, intervalMinutes?: number): CruiseSettings {
    this.assertProject(projectId);
    const previous = this.getCruiseSettings(projectId);
    if (mode === "quiet" && !previous.confirmedAt && !confirmed) throw new Error("Cruise disclosure confirmation is required");
    const updatedAt = new Date().toISOString();
    const confirmedAt = confirmed ? updatedAt : previous.confirmedAt;
    const nextInterval = intervalMinutes ?? previous.intervalMinutes;
    if (!Number.isInteger(nextInterval) || nextInterval < 1) throw new Error("Cruise interval must be a positive whole number of minutes");
    this.database.prepare(
      `INSERT INTO project_cruise_settings (project_id, mode, interval_minutes, confirmed_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET mode = excluded.mode, interval_minutes = excluded.interval_minutes, confirmed_at = excluded.confirmed_at, updated_at = excluded.updated_at`
    ).run(projectId, mode, nextInterval, confirmedAt ?? null, updatedAt);
    return { projectId, mode, intervalMinutes: nextInterval, confirmedAt, updatedAt };
  }

  getCruiseState(projectId: string): CruiseState {
    this.assertProject(projectId);
    const row = this.database.prepare("SELECT * FROM project_cruise_state WHERE project_id = ?").get(projectId) as {
      last_status: CruiseStatus; last_started_at: string | null; last_completed_at: string | null;
      next_eligible_at: string | null; session_run_count: number;
    } | undefined;
    if (!row) throw new Error("Cruise state not found");
    return {
      projectId,
      lastStatus: row.last_status,
      lastStartedAt: row.last_started_at ?? undefined,
      lastCompletedAt: row.last_completed_at ?? undefined,
      nextEligibleAt: row.next_eligible_at ?? undefined,
      sessionRunCount: row.session_run_count
    };
  }

  saveCruiseState(state: CruiseState): void {
    this.assertProject(state.projectId);
    this.database.prepare(
      `INSERT INTO project_cruise_state
       (project_id, last_status, last_started_at, last_completed_at, next_eligible_at, session_run_count)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         last_status = excluded.last_status,
         last_started_at = excluded.last_started_at,
         last_completed_at = excluded.last_completed_at,
         next_eligible_at = excluded.next_eligible_at,
         session_run_count = excluded.session_run_count`
    ).run(state.projectId, state.lastStatus, state.lastStartedAt ?? null, state.lastCompletedAt ?? null, state.nextEligibleAt ?? null, state.sessionRunCount);
  }

  getCruiseTaskState(projectId: string, taskId: string): CruiseTaskState | undefined {
    this.assertProject(projectId);
    const row = this.database.prepare("SELECT * FROM project_cruise_task_state WHERE project_id = ? AND task_id = ?")
      .get(projectId, taskId) as {
        task_version: number; last_source_fingerprint: string | null; last_status: CruiseStatus;
        baseline_json: string | null;
        last_started_at: string | null; last_completed_at: string | null;
      } | undefined;
    return row ? {
      projectId, taskId, taskVersion: row.task_version,
      lastSourceFingerprint: row.last_source_fingerprint ?? undefined,
      baseline: row.baseline_json ? JSON.parse(row.baseline_json) : undefined,
      lastStatus: row.last_status,
      lastStartedAt: row.last_started_at ?? undefined,
      lastCompletedAt: row.last_completed_at ?? undefined
    } : undefined;
  }

  saveCruiseTaskState(state: CruiseTaskState): void {
    this.assertProject(state.projectId);
    this.database.prepare(
      `INSERT INTO project_cruise_task_state
       (project_id, task_id, task_version, last_source_fingerprint, last_status, last_started_at, last_completed_at, baseline_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, task_id) DO UPDATE SET
         task_version = excluded.task_version,
         last_source_fingerprint = excluded.last_source_fingerprint,
         baseline_json = COALESCE(excluded.baseline_json, project_cruise_task_state.baseline_json),
         last_status = excluded.last_status,
         last_started_at = excluded.last_started_at,
         last_completed_at = excluded.last_completed_at`
    ).run(state.projectId, state.taskId, state.taskVersion, state.lastSourceFingerprint ?? null, state.lastStatus,
      state.lastStartedAt ?? null, state.lastCompletedAt ?? null, state.baseline ? JSON.stringify(state.baseline) : null);
  }

  listReviewReports(projectId: string): ReviewReport[] { return this.reviewReports.listReviewReports(projectId); }
  getReviewReport(projectId: string, id: string): ReviewReport | null { return this.reviewReports.getReviewReport(projectId, id); }
  saveReviewReport(report: ReviewReport): ReviewReport { return this.reviewReports.saveReviewReport(report); }
  deleteReviewReport(projectId: string, id: string): boolean { return this.reviewReports.deleteReviewReport(projectId, id); }

  recordInvocation(record: InvocationRecord): void {
    this.database.prepare(
      `INSERT INTO invocations (
        id, project_id, task_id, task_version, prompt_version, schema_version, provider, model,
        loop_calls, provider_requests, tool_names_json, input_tokens, output_tokens,
        total_tokens, input_revision, status, error_kind, error_message, trace_json, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id, record.projectId, record.taskId, record.taskVersion, record.promptVersion, record.schemaVersion,
      record.provider, record.model, record.loopCalls, record.providerRequests, JSON.stringify(record.toolNames),
      record.inputTokens, record.outputTokens, record.totalTokens, record.inputRevision ?? null,
      record.status, record.errorKind ?? null, record.errorMessage ?? null, JSON.stringify(record.trace),
      record.startedAt, record.finishedAt
    );
  }

  listInvocations(projectId: string): InvocationRecord[] {
    this.assertProject(projectId);
    const rows = this.database.prepare("SELECT * FROM invocations WHERE project_id = ? ORDER BY started_at").all(projectId) as unknown as InvocationRow[];
    return rows.map(invocationFromRow);
  }

  async append(event: ExecutionJournalEvent): Promise<void> {
    return this.runtime.append(event);
  }

  async read(invocationId: string): Promise<readonly ExecutionJournalEvent[]> {
    return this.runtime.read(invocationId);
  }

  async writeContent(
    invocationId: string,
    content: string | Uint8Array,
    options: { mediaType?: string; storageClass?: ContentRef["storageClass"] } = {}
  ): Promise<ContentRef> {
    return this.runtime.writeContent(invocationId, content, options);
  }

  async readContent(ref: ContentRef): Promise<Uint8Array | null> {
    return this.runtime.readContent(ref);
  }

  async appendAudit(event: RuntimeAuditEvent): Promise<void> {
    return this.runtime.appendAudit(event);
  }

  async readAudit(invocationId: string): Promise<readonly RuntimeAuditEvent[]> {
    return this.runtime.readAudit(invocationId);
  }

  async deleteJournal(invocationId: string): Promise<void> {
    return this.runtime.deleteJournal(invocationId);
  }

  async deleteExpiredJournals(now: Date): Promise<number> {
    return this.runtime.deleteExpiredJournals(now);
  }

  private saveAnnotation(
    projectId: string,
    draft: TagDraft,
    kind: "author-note"
  ): Annotation {
    const id = randomUUID();
    const now = new Date().toISOString();
    const result = this.database
      .prepare(
        `INSERT INTO annotations (id, project_id, document_id, kind, text, anchor_json, created_at)
         SELECT ?, ?, id, ?, ?, ?, ? FROM documents WHERE id = ? AND project_id = ? AND status = 'active'`
      )
      .run(id, projectId, kind, draft.text, JSON.stringify(draft.anchor), now, draft.anchor.documentId, projectId);
    if (result.changes !== 1) {
      throw new Error("Document not found in project");
    }
    return {
      id,
      projectId,
      documentId: draft.anchor.documentId,
      kind,
      text: draft.text,
      anchor: draft.anchor,
      createdAt: now
    };
  }

  private assertProject(projectId: string): void {
    const found = this.database.prepare("SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL").get(projectId);
    if (!found) throw new Error("Project not found");
  }

  close(): void {
    this.database.close();
  }

  private seed(): void {
    const count = Number(this.database.prepare("SELECT COUNT(*) AS count FROM projects").get()?.count ?? 0);
    if (count > 0) {
      return;
    }
    const now = new Date().toISOString();
    const projectId = randomUUID();
    const documentId = randomUUID();
    this.transaction(() => {
      this.database.prepare(
        "INSERT INTO projects (id, title, manuscript_mode, structure_revision, created_at, updated_at) VALUES (?, ?, 'chapters', 1, ?, ?)"
      ).run(projectId, untitled, now, now);
      this.database.prepare(
        "INSERT INTO project_story_info (project_id, title, description, revision, updated_at) VALUES (?, '', '', 1, ?)"
      ).run(projectId, now);
      this.database.prepare(
        "INSERT INTO project_memory_state (project_id, generation) VALUES (?, 0)"
      ).run(projectId);
      this.memoryFiles.initializeProject(projectId, now);
      this.database.prepare("INSERT INTO project_cruise_settings (project_id, mode, updated_at) VALUES (?, 'off', ?)").run(projectId, now);
      this.database.prepare("INSERT INTO project_cruise_state (project_id, last_status, session_run_count) VALUES (?, 'disabled', 0)").run(projectId);
      this.database
        .prepare(
          "INSERT INTO documents (id, project_id, kind, title, order_index, content_json, revision, updated_at) VALUES (?, ?, 'chapter', ?, 0, ?, 1, ?)"
        )
        .run(documentId, projectId, "第一章", JSON.stringify(emptyDocumentContent()), now);
    });
  }

  private storyInfo(projectId: string): StoryInfoRow {
    const row = this.database.prepare("SELECT * FROM project_story_info WHERE project_id = ?").get(projectId) as StoryInfoRow | undefined;
    if (!row) throw new Error("Story info not found");
    return row;
  }

  private transaction<T>(write: () => T): T {
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const result = write();
      this.database.exec("COMMIT;");
      return result;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  private activeDocuments(projectId: string): DocumentRow[] {
    return this.database.prepare("SELECT * FROM documents WHERE project_id = ? AND status = 'active' ORDER BY order_index, id")
      .all(projectId) as unknown as DocumentRow[];
  }

  private projectFor(projectId: string): Project {
    const row = this.database.prepare(`${projectRows} WHERE p.id = ? AND p.deleted_at IS NULL`).get(projectId) as ProjectRow | undefined;
    if (!row) throw new Error("Project not found");
    return projectFromRow(row);
  }

  private structureProject(projectId: string, expectedRevision: number): Project {
    const project = this.projectFor(projectId);
    if (project.structureRevision !== expectedRevision) throw new Error("Project structure revision conflict");
    return project;
  }

  private structureResult(projectId: string): ProjectStructureResult {
    return { project: this.projectFor(projectId), documents: this.activeDocuments(projectId).map(documentFromRow) };
  }
}
