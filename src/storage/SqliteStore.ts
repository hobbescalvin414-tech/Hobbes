import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Annotation, AuthorIntent, AuthorTag, IntentDraft, TagDraft, TextAnchor, TrashedAnnotation } from "../domain/annotation";
import { emptyDocumentContent, getDocumentText, type Document, type DocumentContent, type DocumentRecovery, type TrashedDocument } from "../domain/document";
import type { ManuscriptMode, Project, ProjectData, ProjectStructureResult, ProjectSummary } from "../domain/project";
import type { StoryInfo } from "../domain/storyInfo";
import type { EditorPreferences } from "../domain/preferences";
import { countManuscriptWords } from "../domain/wordCount";
import type { InvocationRecord } from "../domain/invocation";
import type { ProjectMemoryCandidate, ProjectMemoryItem, ProjectMemorySnapshot, ProjectMemoryUpdate } from "../domain/memory";
import { migrations } from "./migrations";
import type { Store } from "./Store";
import {
  RUNTIME_JOURNAL_RETENTION_MS,
  type ContentRef,
  type RuntimeAuditEvent,
  type RuntimePersistence
} from "../runtime/persistence";
import type { ExecutionJournalEvent } from "../runtime/types";

type ProjectRow = {
  id: string;
  title: string;
  manuscript_mode: ManuscriptMode;
  structure_revision: number;
  created_at: string;
  updated_at: string;
};
type StoryInfoRow = { project_id: string; title: string; description: string; revision: number; updated_at: string };
type DocumentRow = {
  id: string;
  project_id: string;
  kind: "chapter";
  title: string;
  order_index: number;
  content_json: string;
  revision: number;
  updated_at: string;
  status: "active" | "trashed";
  deleted_at: string | null;
};
type AnnotationRow = {
  id: string;
  project_id: string;
  document_id: string;
  kind: Annotation["kind"];
  text: string;
  anchor_json: string;
  created_at: string;
  status: "active" | "trashed";
  deleted_at: string | null;
};
type MemoryRow = {
  id: string;
  project_id: string;
  topic_key: string;
  kind: ProjectMemoryItem["kind"];
  statement: string;
  certainty: ProjectMemoryItem["certainty"];
  source: ProjectMemoryItem["source"];
  source_quote: string | null;
  source_session_id: string | null;
  source_document_id: string | null;
  source_revision: number | null;
  status: ProjectMemoryItem["status"];
  supersedes_id: string | null;
  superseded_by: string | null;
  last_confirmed_at: string | null;
  generation: number;
  created_at: string;
  updated_at: string;
};
type InvocationRow = {
  id: string;
  project_id: string;
  task_id: string;
  task_version: number;
  prompt_version: string;
  schema_version: string;
  provider: string;
  model: string;
  loop_calls: number;
  provider_requests: number;
  tool_names_json: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_revision: number | null;
  status: InvocationRecord["status"];
  error_kind: InvocationRecord["errorKind"] | null;
  error_message: string | null;
  trace_json: string;
  started_at: string;
  finished_at: string;
};

export class SqliteStore implements Store, RuntimePersistence {
  private readonly database: DatabaseSync;
  private readonly path: string;

  constructor(path: string, options: { seed?: boolean } = {}) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.database.exec("PRAGMA foreign_keys = ON;");
    this.database.exec("PRAGMA journal_mode = WAL;");
    try {
      this.runMigrations();
      if (options.seed) this.seed();
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  listProjects(): ProjectSummary[] {
    const rows = this.database.prepare("SELECT * FROM projects ORDER BY updated_at DESC, id").all() as unknown as ProjectRow[];
    return rows.map((row) => {
      const story = this.storyInfo(row.id);
      const documents = this.database
        .prepare("SELECT * FROM documents WHERE project_id = ? AND status = 'active' ORDER BY order_index, id")
        .all(row.id) as unknown as DocumentRow[];
      return {
        id: row.id,
        projectTitle: row.title,
        novelTitle: story.title,
        manuscriptMode: row.manuscript_mode,
        wordCount: documents.reduce((total, document) => {
          const content = JSON.parse(document.content_json) as DocumentContent;
          return total + countManuscriptWords(getDocumentText(content));
        }, 0),
        updatedAt: row.updated_at
      };
    });
  }

  getProject(projectId: string): ProjectData {
    const projectRow = this.database.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as ProjectRow | undefined;
    if (!projectRow) throw new Error("Project not found");
    const documentRows = this.database
      .prepare("SELECT * FROM documents WHERE project_id = ? AND status = 'active' ORDER BY order_index, id")
      .all(projectId) as unknown as DocumentRow[];
    const annotationRows = this.database
      .prepare(`SELECT annotations.* FROM annotations
                JOIN documents ON documents.id = annotations.document_id
                WHERE annotations.project_id = ? AND annotations.status = 'active' AND documents.status = 'active'
                ORDER BY annotations.created_at`)
      .all(projectId) as unknown as AnnotationRow[];
    return {
      project: this.toProject(projectRow),
      storyInfo: this.toStoryInfo(this.storyInfo(projectId)),
      documents: documentRows.map((row) => this.toDocument(row)),
      annotations: annotationRows.map((row) => this.toAnnotation(row)),
      memory: this.getProjectMemory(projectId)
    };
  }

  createProject(input: { template: ManuscriptMode; projectTitle: string }): ProjectData {
    const projectId = randomUUID();
    const documentId = randomUUID();
    const now = new Date().toISOString();
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      this.database.prepare(
        `INSERT INTO projects
         (id, title, manuscript_mode, structure_revision, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`
      ).run(projectId, input.projectTitle, input.template, now, now);
      this.database.prepare(
        "INSERT INTO project_story_info (project_id, title, description, revision, updated_at) VALUES (?, '', '', 1, ?)"
      ).run(projectId, now);
      this.database.prepare(
        `INSERT INTO documents
         (id, project_id, kind, title, order_index, content_json, revision, updated_at)
         VALUES (?, ?, 'chapter', '', 0, ?, 1, ?)`
      ).run(documentId, projectId, JSON.stringify(emptyDocumentContent()), now);
      this.database.prepare("INSERT INTO project_memory_state (project_id, generation) VALUES (?, 0)").run(projectId);
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return this.getProject(projectId);
  }

  createDocument(input: { projectId: string; afterDocumentId: string; expectedStructureRevision: number }): ProjectStructureResult {
    this.database.exec("BEGIN IMMEDIATE;");
    try {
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
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return this.structureResult(input.projectId);
  }

  renameDocument(input: { projectId: string; documentId: string; title: string; expectedStructureRevision: number }): ProjectStructureResult {
    this.database.exec("BEGIN IMMEDIATE;");
    try {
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
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return this.structureResult(input.projectId);
  }

  listTrashedDocuments(projectId: string): TrashedDocument[] {
    this.assertProject(projectId);
    const rows = this.database
      .prepare("SELECT * FROM documents WHERE project_id = ? AND status = 'trashed' ORDER BY deleted_at DESC, id")
      .all(projectId) as unknown as DocumentRow[];
    return rows.map((row) => ({ ...this.toDocument(row), deletedAt: row.deleted_at! }));
  }

  moveDocumentToTrash(input: { projectId: string; documentId: string; expectedStructureRevision: number }): ProjectStructureResult {
    this.database.exec("BEGIN IMMEDIATE;");
    try {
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
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return this.structureResult(input.projectId);
  }

  restoreDocument(input: { projectId: string; documentId: string; expectedStructureRevision: number }): ProjectStructureResult {
    this.database.exec("BEGIN IMMEDIATE;");
    try {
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
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return this.structureResult(input.projectId);
  }

  updateStoryInfo(input: { projectId: string; title: string; description: string; expectedRevision: number }): StoryInfo {
    const now = new Date().toISOString();
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const result = this.database.prepare(
        `UPDATE project_story_info
         SET title = ?, description = ?, revision = revision + 1, updated_at = ?
         WHERE project_id = ? AND revision = ?`
      ).run(input.title, input.description, now, input.projectId, input.expectedRevision);
      if (result.changes !== 1) {
        this.assertProject(input.projectId);
        throw new Error("Story info revision conflict");
      }
      this.database.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, input.projectId);
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return this.toStoryInfo(this.storyInfo(input.projectId));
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
    const projectRow = this.database.prepare("SELECT * FROM projects ORDER BY created_at, id LIMIT 1").get() as ProjectRow | undefined;
    if (!projectRow) {
      throw new Error("Project not found");
    }
    return this.getProject(projectRow.id);
  }

  getDocument(id: string): Document | null {
    const row = this.database.prepare("SELECT * FROM documents WHERE id = ? AND status = 'active'").get(id) as DocumentRow | undefined;
    return row ? this.toDocument(row) : null;
  }

  saveDocument(id: string, content: DocumentContent, expectedRevision: number): Document {
    const now = new Date().toISOString();
    const result = this.database
      .prepare(
        "UPDATE documents SET content_json = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ? AND status = 'active'"
      )
      .run(JSON.stringify(content), now, id, expectedRevision);
    if (result.changes !== 1) {
      const current = this.getDocument(id);
      if (!current) {
        throw new Error("Document not found");
      }
      throw new Error(`Document revision conflict: expected ${expectedRevision}, current ${current.revision}`);
    }
    this.database.prepare(
      "UPDATE projects SET updated_at = ? WHERE id = (SELECT project_id FROM documents WHERE id = ?)"
    ).run(now, id);
    const document = this.getDocument(id);
    if (!document) {
      throw new Error("Document not found after save");
    }
    return document;
  }

  getDocumentRecovery(documentId: string): DocumentRecovery | null {
    const row = this.database.prepare("SELECT * FROM document_recovery WHERE document_id = ?").get(documentId) as {
      document_id: string; base_revision: number; content_json: string; updated_at: string;
    } | undefined;
    return row ? { documentId: row.document_id, baseRevision: row.base_revision, content: JSON.parse(row.content_json) as DocumentContent, updatedAt: row.updated_at } : null;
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
    return rows.map((row) => this.toAnnotation(row));
  }

  saveIntent(projectId: string, draft: IntentDraft): AuthorIntent {
    return this.saveAnnotation(projectId, draft, "author-intent") as AuthorIntent;
  }

  saveIntentWithMemory(
    projectId: string,
    draft: IntentDraft,
    candidate: ProjectMemoryCandidate | null
  ): { intent: AuthorIntent; memoryUpdate?: ProjectMemoryUpdate; memory: ProjectMemorySnapshot } {
    let saved!: { intent: AuthorIntent; memoryUpdate?: ProjectMemoryUpdate; memory: ProjectMemorySnapshot };
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const document = this.getDocument(draft.anchor.documentId);
      if (!document || document.projectId !== projectId || document.revision !== draft.anchor.revision) {
        throw new Error("Document changed while Stuck? was open");
      }
      if (candidate && this.memoryGeneration(projectId) !== candidate.expectedGeneration) {
        throw new Error("Project memory changed while Stuck? was open");
      }
      const intent = this.saveAnnotation(projectId, draft, "author-intent") as AuthorIntent;
      const memoryUpdate = candidate ? this.insertMemory(projectId, candidate) : undefined;
      saved = { intent, memoryUpdate, memory: this.getProjectMemory(projectId) };
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return saved;
  }

  saveTag(projectId: string, draft: TagDraft): AuthorTag {
    return this.saveAnnotation(projectId, draft, "author-note") as AuthorTag;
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
    return rows.map((row) => ({ ...this.toAnnotation(row), deletedAt: row.deleted_at! }));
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
    return this.toAnnotation({ ...row, status: "active", deleted_at: null });
  }

  getProjectMemory(projectId: string): ProjectMemorySnapshot {
    this.assertProject(projectId);
    const rows = this.database
      .prepare("SELECT * FROM project_memory_items WHERE project_id = ? AND status = 'active' ORDER BY generation DESC, created_at DESC")
      .all(projectId) as unknown as MemoryRow[];
    return { generation: this.memoryGeneration(projectId), items: rows.map((row) => this.toMemory(row)) };
  }

  correctProjectMemory(projectId: string, id: string, statement: string, expectedGeneration: number): ProjectMemorySnapshot {
    let snapshot!: ProjectMemorySnapshot;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      this.checkMemoryGeneration(projectId, expectedGeneration);
      const previous = this.activeMemoryRow(projectId, id);
      this.insertMemory(projectId, {
        topicKey: previous.topic_key,
        kind: previous.kind,
        statement,
        certainty: "confirmed",
        authorQuote: statement,
        sourceSessionId: "manual",
        sourceDocumentId: previous.source_document_id ?? "",
        sourceRevision: previous.source_revision ?? 0,
        expectedGeneration
      }, "author-correction");
      snapshot = this.getProjectMemory(projectId);
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return snapshot;
  }

  forgetProjectMemory(projectId: string, id: string, expectedGeneration: number): ProjectMemorySnapshot {
    let snapshot!: ProjectMemorySnapshot;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      this.checkMemoryGeneration(projectId, expectedGeneration);
      this.activeMemoryRow(projectId, id);
      const now = new Date().toISOString();
      this.database.prepare("UPDATE project_memory_items SET status = 'superseded', updated_at = ? WHERE id = ?").run(now, id);
      this.setMemoryGeneration(projectId, expectedGeneration + 1);
      snapshot = this.getProjectMemory(projectId);
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return snapshot;
  }

  clearProjectMemory(projectId: string, expectedGeneration: number): ProjectMemorySnapshot {
    let snapshot!: ProjectMemorySnapshot;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      this.checkMemoryGeneration(projectId, expectedGeneration);
      this.database
        .prepare("UPDATE project_memory_items SET status = 'superseded', updated_at = ? WHERE project_id = ? AND status = 'active'")
        .run(new Date().toISOString(), projectId);
      this.setMemoryGeneration(projectId, expectedGeneration + 1);
      snapshot = this.getProjectMemory(projectId);
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return snapshot;
  }

  undoProjectMemory(projectId: string, id: string): ProjectMemorySnapshot {
    let snapshot!: ProjectMemorySnapshot;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.database.prepare("SELECT * FROM project_memory_items WHERE id = ? AND project_id = ?").get(id, projectId) as MemoryRow | undefined;
      if (!row || row.status !== "active") throw new Error("Memory update is no longer active");
      const now = new Date().toISOString();
      this.database.prepare("UPDATE project_memory_items SET status = 'superseded', updated_at = ? WHERE id = ?").run(now, id);
      if (row.supersedes_id) {
        this.database
          .prepare("UPDATE project_memory_items SET status = 'active', superseded_by = NULL, updated_at = ? WHERE id = ? AND superseded_by = ?")
          .run(now, row.supersedes_id, row.id);
      }
      this.setMemoryGeneration(projectId, this.memoryGeneration(projectId) + 1);
      snapshot = this.getProjectMemory(projectId);
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return snapshot;
  }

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
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      taskId: row.task_id,
      taskVersion: row.task_version,
      promptVersion: row.prompt_version,
      schemaVersion: row.schema_version,
      provider: row.provider,
      model: row.model,
      loopCalls: row.loop_calls,
      providerRequests: row.provider_requests,
      toolNames: JSON.parse(row.tool_names_json) as string[],
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      totalTokens: row.total_tokens,
      inputRevision: row.input_revision ?? undefined,
      status: row.status,
      errorKind: row.error_kind ?? undefined,
      errorMessage: row.error_message ?? undefined,
      trace: JSON.parse(row.trace_json) as InvocationRecord["trace"],
      startedAt: row.started_at,
      finishedAt: row.finished_at
    }));
  }

  async append(event: ExecutionJournalEvent): Promise<void> {
    const existing = this.database
      .prepare(
        `SELECT invocation_id, sequence, version, occurred_at, type, payload_json
         FROM runtime_journal_events WHERE event_id = ?`
      )
      .get(event.eventId) as {
        invocation_id: string;
        sequence: number;
        version: number;
        occurred_at: string;
        type: string;
        payload_json: string;
      } | undefined;
    if (existing) {
      if (
        existing.invocation_id !== event.invocationId ||
        existing.sequence !== event.sequence ||
        existing.version !== event.version ||
        existing.occurred_at !== event.occurredAt ||
        existing.type !== event.type ||
        existing.payload_json !== JSON.stringify(event.payload)
      ) {
        throw new Error("Journal event ID collision");
      }
      return;
    }
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const journal = this.database
        .prepare("SELECT invocation_id FROM runtime_journals WHERE invocation_id = ?")
        .get(event.invocationId);
      if (!journal) {
        const projectId = event.type === "invocation/started" && isRecord(event.payload)
          ? stringValue(event.payload.projectId)
          : undefined;
        if (!projectId) throw new Error("The first journal event must identify its project");
        this.assertProject(projectId);
        const createdAt = event.occurredAt;
        const createdAtMs = new Date(createdAt).getTime();
        if (!Number.isFinite(createdAtMs)) throw new Error("Journal event occurredAt is invalid");
        const expiresAt = new Date(createdAtMs + RUNTIME_JOURNAL_RETENTION_MS).toISOString();
        this.database.prepare(
          "INSERT INTO runtime_journals (invocation_id, project_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
        ).run(event.invocationId, projectId, createdAt, expiresAt);
      }

      const previous = this.database
        .prepare("SELECT MAX(sequence) AS sequence FROM runtime_journal_events WHERE invocation_id = ?")
        .get(event.invocationId) as { sequence: number | null };
      const expected = (previous.sequence ?? 0) + 1;
      if (event.sequence !== expected) throw new Error(`Journal sequence must follow ${expected - 1}`);
      this.database.prepare(
        `INSERT INTO runtime_journal_events
         (event_id, invocation_id, sequence, version, occurred_at, type, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        event.eventId,
        event.invocationId,
        event.sequence,
        event.version,
        event.occurredAt,
        event.type,
        JSON.stringify(event.payload)
      );
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  async read(invocationId: string): Promise<readonly ExecutionJournalEvent[]> {
    const rows = this.database.prepare(
      `SELECT event_id, invocation_id, sequence, version, occurred_at, type, payload_json
       FROM runtime_journal_events WHERE invocation_id = ? ORDER BY sequence`
    ).all(invocationId) as unknown as Array<{
      event_id: string;
      invocation_id: string;
      sequence: number;
      version: number;
      occurred_at: string;
      type: string;
      payload_json: string;
    }>;
    return rows.map((row) => ({
      eventId: row.event_id,
      invocationId: row.invocation_id,
      sequence: row.sequence,
      version: row.version,
      occurredAt: row.occurred_at,
      type: row.type,
      payload: JSON.parse(row.payload_json) as ExecutionJournalEvent["payload"]
    }));
  }

  async writeContent(
    invocationId: string,
    content: string | Uint8Array,
    options: { mediaType?: string; storageClass?: ContentRef["storageClass"] } = {}
  ): Promise<ContentRef> {
    this.assertJournal(invocationId);
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const ref: ContentRef = {
      id: randomUUID(),
      invocationId,
      mediaType: options.mediaType ?? "application/octet-stream",
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      storageClass: options.storageClass ?? "ephemeral"
    };
    this.database.prepare(
      `INSERT INTO runtime_content_refs
       (id, invocation_id, media_type, byte_length, sha256, storage_class, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      ref.id,
      ref.invocationId,
      ref.mediaType,
      ref.byteLength,
      ref.sha256,
      ref.storageClass,
      bytes,
      new Date().toISOString()
    );
    return ref;
  }

  async readContent(ref: ContentRef): Promise<Uint8Array | null> {
    const row = this.database.prepare(
      `SELECT content, media_type, byte_length, sha256, storage_class
       FROM runtime_content_refs WHERE id = ? AND invocation_id = ?`
    ).get(ref.id, ref.invocationId) as {
      content: Uint8Array;
      media_type: string;
      byte_length: number;
      sha256: string;
      storage_class: ContentRef["storageClass"];
    } | undefined;
    if (!row) return null;
    if (
      row.media_type !== ref.mediaType ||
      row.byte_length !== ref.byteLength ||
      row.sha256 !== ref.sha256 ||
      row.storage_class !== ref.storageClass
    ) {
      throw new Error("Content reference metadata mismatch");
    }
    const bytes = new Uint8Array(row.content);
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (bytes.byteLength !== ref.byteLength || hash !== ref.sha256) {
      throw new Error("Content reference integrity check failed");
    }
    return bytes;
  }

  async appendAudit(event: RuntimeAuditEvent): Promise<void> {
    this.assertProject(event.projectId);
    this.database.prepare(
      `INSERT OR IGNORE INTO runtime_audit_events (
        event_id, invocation_id, sequence, project_id, product_session_id, task_id, task_version,
        provider, model, event_type, status, request_id, tool_name, terminal_name,
        content_hash, byte_length, token_length, source_revision, prompt_version,
        schema_version, duration_ms, input_tokens, output_tokens, total_tokens,
        estimated_cost_usd, retry_count, compaction_count, error_code, occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      event.eventId, event.invocationId, event.sequence, event.projectId, event.productSessionId ?? null,
      event.taskId, event.taskVersion, event.provider ?? null, event.model ?? null,
      event.eventType, event.status ?? null, event.requestId ?? null, event.toolName ?? null,
      event.terminalName ?? null, event.contentHash ?? null, event.byteLength ?? null,
      event.tokenLength ?? null, event.sourceRevision ?? null, event.promptVersion ?? null,
      event.schemaVersion ?? null, event.durationMs ?? null, event.inputTokens ?? null,
      event.outputTokens ?? null, event.totalTokens ?? null, event.estimatedCostUsd ?? null,
      event.retryCount ?? null, event.compactionCount ?? null, event.errorCode ?? null,
      event.occurredAt
    );
  }

  async readAudit(invocationId: string): Promise<readonly RuntimeAuditEvent[]> {
    const rows = this.database.prepare(
      "SELECT * FROM runtime_audit_events WHERE invocation_id = ? ORDER BY sequence"
    ).all(invocationId) as unknown as Array<Record<string, string | number | null>>;
    return rows.map((row) => compact({
      eventId: row.event_id as string,
      invocationId: row.invocation_id as string,
      sequence: row.sequence as number,
      projectId: row.project_id as string,
      productSessionId: row.product_session_id as string | null,
      taskId: row.task_id as string,
      taskVersion: row.task_version as string,
      provider: row.provider as string | null,
      model: row.model as string | null,
      eventType: row.event_type as string,
      status: row.status as string | null,
      requestId: row.request_id as string | null,
      toolName: row.tool_name as string | null,
      terminalName: row.terminal_name as string | null,
      contentHash: row.content_hash as string | null,
      byteLength: row.byte_length as number | null,
      tokenLength: row.token_length as number | null,
      sourceRevision: row.source_revision as number | null,
      promptVersion: row.prompt_version as string | null,
      schemaVersion: row.schema_version as string | null,
      durationMs: row.duration_ms as number | null,
      inputTokens: row.input_tokens as number | null,
      outputTokens: row.output_tokens as number | null,
      totalTokens: row.total_tokens as number | null,
      estimatedCostUsd: row.estimated_cost_usd as number | null,
      retryCount: row.retry_count as number | null,
      compactionCount: row.compaction_count as number | null,
      errorCode: row.error_code as string | null,
      occurredAt: row.occurred_at as string
    })) as RuntimeAuditEvent[];
  }

  async deleteJournal(invocationId: string): Promise<void> {
    this.database.prepare("DELETE FROM runtime_journals WHERE invocation_id = ?").run(invocationId);
  }

  async deleteExpiredJournals(now: Date): Promise<number> {
    return Number(this.database.prepare("DELETE FROM runtime_journals WHERE expires_at <= ?").run(now.toISOString()).changes);
  }

  private saveAnnotation(
    projectId: string,
    draft: IntentDraft | TagDraft,
    kind: "author-intent" | "author-note"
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
    const found = this.database.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId);
    if (!found) throw new Error("Project not found");
  }

  private assertJournal(invocationId: string): void {
    const found = this.database.prepare("SELECT 1 FROM runtime_journals WHERE invocation_id = ?").get(invocationId);
    if (!found) throw new Error("Runtime journal not found");
  }

  private memoryGeneration(projectId: string): number {
    this.assertProject(projectId);
    const row = this.database.prepare("SELECT generation FROM project_memory_state WHERE project_id = ?").get(projectId) as { generation: number } | undefined;
    return row?.generation ?? 0;
  }

  private setMemoryGeneration(projectId: string, generation: number): void {
    this.database
      .prepare("INSERT INTO project_memory_state (project_id, generation) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET generation = excluded.generation")
      .run(projectId, generation);
  }

  private checkMemoryGeneration(projectId: string, expected: number): void {
    if (this.memoryGeneration(projectId) !== expected) throw new Error("Project memory generation conflict");
  }

  private activeMemoryRow(projectId: string, id: string): MemoryRow {
    const row = this.database
      .prepare("SELECT * FROM project_memory_items WHERE id = ? AND project_id = ? AND status = 'active'")
      .get(id, projectId) as MemoryRow | undefined;
    if (!row) throw new Error("Active project memory not found");
    return row;
  }

  private insertMemory(
    projectId: string,
    candidate: ProjectMemoryCandidate,
    source: ProjectMemoryItem["source"] = "stuck-author"
  ): ProjectMemoryUpdate {
    this.checkMemoryGeneration(projectId, candidate.expectedGeneration);
    const topicKey = candidate.topicKey.trim();
    if (!topicKey) throw new Error("Project memory topic must not be empty");
    const previous = this.database
      .prepare("SELECT * FROM project_memory_items WHERE project_id = ? AND topic_key = ? AND status = 'active' ORDER BY generation DESC LIMIT 1")
      .get(projectId, topicKey) as MemoryRow | undefined;
    const id = randomUUID();
    const now = new Date().toISOString();
    const generation = candidate.expectedGeneration + 1;
    this.database.prepare(
      `INSERT INTO project_memory_items (
        id, project_id, topic_key, kind, statement, certainty, source, source_quote, source_session_id,
        source_document_id, source_revision, status, supersedes_id, superseded_by,
        last_confirmed_at, generation, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?, ?, ?)`
    ).run(
      id, projectId, topicKey, candidate.kind, candidate.statement,
      source === "author-correction" ? "confirmed" : candidate.certainty, source, candidate.authorQuote,
      source === "stuck-author" ? candidate.sourceSessionId : null,
      candidate.sourceDocumentId || null, candidate.sourceRevision || null, previous?.id ?? null,
      now, generation, now, now
    );
    if (previous) {
      this.database
        .prepare("UPDATE project_memory_items SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?")
        .run(id, now, previous.id);
    }
    this.setMemoryGeneration(projectId, generation);
    const item = this.database.prepare("SELECT * FROM project_memory_items WHERE id = ?").get(id) as MemoryRow;
    return { item: this.toMemory(item), previousItemId: previous?.id };
  }

  close(): void {
    this.database.close();
  }

  private runMigrations(): void {
    const version = Number(this.database.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    for (const migration of migrations.filter((item) => item.version > version)) {
      if (migration.version >= 7 && version > 0) this.backUpBeforeMigration(migration.version);
      this.database.exec("BEGIN IMMEDIATE;");
      try {
        this.database.exec(migration.sql);
        this.database
          .prepare("INSERT INTO migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, new Date().toISOString());
        this.database.exec(`PRAGMA user_version = ${migration.version};`);
        if (migration.version >= 7) this.checkIntegrity(migration.version);
        this.database.exec("COMMIT;");
      } catch (error) {
        this.database.exec("ROLLBACK;");
        throw error;
      }
    }
  }

  private backUpBeforeMigration(version: number): void {
    if (this.path === ":memory:") return;
    let backupPath = `${this.path}.pre-v${version}.sqlite`;
    let suffix = 1;
    while (existsSync(backupPath)) {
      backupPath = `${this.path}.pre-v${version}-${suffix}.sqlite`;
      suffix += 1;
    }
    this.database.prepare("VACUUM INTO ?").run(backupPath);
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    try {
      const result = backup.prepare("PRAGMA quick_check").get() as { quick_check: string };
      if (result.quick_check !== "ok") throw new Error(`Pre-V${version} backup failed quick_check: ${result.quick_check}`);
    } finally {
      backup.close();
    }
  }

  private checkIntegrity(version: number): void {
    const foreignKeys = this.database.prepare("PRAGMA foreign_key_check").all();
    if (foreignKeys.length > 0) throw new Error(`V${version} migration failed foreign_key_check`);
    const result = this.database.prepare("PRAGMA quick_check").get() as { quick_check: string };
    if (result.quick_check !== "ok") throw new Error(`V${version} migration failed quick_check: ${result.quick_check}`);
  }

  private seed(): void {
    const count = Number(this.database.prepare("SELECT COUNT(*) AS count FROM projects").get()?.count ?? 0);
    if (count > 0) {
      return;
    }
    const now = new Date().toISOString();
    const projectId = randomUUID();
    const documentId = randomUUID();
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      this.database.prepare(
        "INSERT INTO projects (id, title, manuscript_mode, structure_revision, created_at, updated_at) VALUES (?, ?, 'chapters', 1, ?, ?)"
      ).run(projectId, "未命名项目", now, now);
      this.database.prepare(
        "INSERT INTO project_story_info (project_id, title, description, revision, updated_at) VALUES (?, '', '', 1, ?)"
      ).run(projectId, now);
      this.database.prepare(
        "INSERT INTO project_memory_state (project_id, generation) VALUES (?, 0)"
      ).run(projectId);
      this.database
        .prepare(
          "INSERT INTO documents (id, project_id, kind, title, order_index, content_json, revision, updated_at) VALUES (?, ?, 'chapter', ?, 0, ?, 1, ?)"
        )
        .run(documentId, projectId, "第一章", JSON.stringify(emptyDocumentContent()), now);
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  private toProject(row: ProjectRow): Project {
    return {
      id: row.id,
      title: row.title,
      manuscriptMode: row.manuscript_mode,
      structureRevision: row.structure_revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private storyInfo(projectId: string): StoryInfoRow {
    const row = this.database.prepare("SELECT * FROM project_story_info WHERE project_id = ?").get(projectId) as StoryInfoRow | undefined;
    if (!row) throw new Error("Story info not found");
    return row;
  }

  private toStoryInfo(row: StoryInfoRow) {
    return {
      projectId: row.project_id,
      title: row.title,
      description: row.description,
      revision: row.revision,
      updatedAt: row.updated_at
    };
  }

  private structureProject(projectId: string, expectedRevision: number): Project {
    const row = this.database.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as ProjectRow | undefined;
    if (!row) throw new Error("Project not found");
    const project = this.toProject(row);
    if (project.structureRevision !== expectedRevision) throw new Error("Project structure revision conflict");
    return project;
  }

  private structureResult(projectId: string): ProjectStructureResult {
    const data = this.getProject(projectId);
    return { project: data.project, documents: data.documents };
  }

  private toDocument(row: DocumentRow): Document {
    return {
      id: row.id,
      projectId: row.project_id,
      kind: row.kind,
      title: row.title,
      order: row.order_index,
      content: JSON.parse(row.content_json) as DocumentContent,
      revision: row.revision,
      updatedAt: row.updated_at
    };
  }

  private toAnnotation(row: AnnotationRow): Annotation {
    if (row.kind !== "author-intent" && row.kind !== "author-note") {
      throw new Error(`Unsupported persisted annotation kind: ${String(row.kind)}`);
    }
    return {
      id: row.id,
      projectId: row.project_id,
      documentId: row.document_id,
      kind: row.kind,
      text: row.text,
      anchor: JSON.parse(row.anchor_json) as TextAnchor,
      createdAt: row.created_at
    };
  }

  private toMemory(row: MemoryRow): ProjectMemoryItem {
    return {
      id: row.id,
      projectId: row.project_id,
      topicKey: row.topic_key,
      kind: row.kind,
      statement: row.statement,
      certainty: row.certainty,
      source: row.source,
      sourceQuote: row.source_quote ?? undefined,
      sourceSessionId: row.source_session_id ?? undefined,
      sourceDocumentId: row.source_document_id ?? undefined,
      sourceRevision: row.source_revision ?? undefined,
      status: row.status,
      supersedesId: row.supersedes_id ?? undefined,
      supersededBy: row.superseded_by ?? undefined,
      lastConfirmedAt: row.last_confirmed_at ?? undefined,
      generation: row.generation,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null)) as Partial<T>;
}
