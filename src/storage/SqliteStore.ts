import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Annotation, AuthorIntent, AuthorTag, IntentDraft, TagDraft, TextAnchor } from "../domain/annotation";
import { emptyDocumentContent, type Document, type DocumentContent } from "../domain/document";
import type { Project, ProjectData } from "../domain/project";
import type { InvocationRecord } from "../domain/invocation";
import type { ProjectMemoryCandidate, ProjectMemoryItem, ProjectMemorySnapshot, ProjectMemoryUpdate } from "../domain/memory";
import { migrations } from "./migrations";
import type { Store } from "./Store";

type ProjectRow = { id: string; title: string; created_at: string };
type DocumentRow = {
  id: string;
  project_id: string;
  kind: "chapter";
  title: string;
  order_index: number;
  content_json: string;
  revision: number;
  updated_at: string;
};
type AnnotationRow = {
  id: string;
  project_id: string;
  document_id: string;
  kind: Annotation["kind"];
  text: string;
  anchor_json: string;
  created_at: string;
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

export class SqliteStore implements Store {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.database.exec("PRAGMA foreign_keys = ON;");
    this.database.exec("PRAGMA journal_mode = WAL;");
    this.runMigrations();
    this.seed();
  }

  openProject(): ProjectData {
    const projectRow = this.database.prepare("SELECT * FROM projects ORDER BY created_at LIMIT 1").get() as ProjectRow | undefined;
    if (!projectRow) {
      throw new Error("Project not found");
    }
    const documentRows = this.database
      .prepare("SELECT * FROM documents WHERE project_id = ? ORDER BY order_index")
      .all(projectRow.id) as unknown as DocumentRow[];
    const annotationRows = this.database
      .prepare("SELECT * FROM annotations WHERE project_id = ? ORDER BY created_at")
      .all(projectRow.id) as unknown as AnnotationRow[];
    return {
      project: this.toProject(projectRow),
      documents: documentRows.map((row) => this.toDocument(row)),
      annotations: annotationRows.map((row) => this.toAnnotation(row)),
      memory: this.getProjectMemory(projectRow.id)
    };
  }

  getDocument(id: string): Document | null {
    const row = this.database.prepare("SELECT * FROM documents WHERE id = ?").get(id) as DocumentRow | undefined;
    return row ? this.toDocument(row) : null;
  }

  saveDocument(id: string, content: DocumentContent, expectedRevision: number): Document {
    const now = new Date().toISOString();
    const result = this.database
      .prepare(
        "UPDATE documents SET content_json = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?"
      )
      .run(JSON.stringify(content), now, id, expectedRevision);
    if (result.changes !== 1) {
      const current = this.getDocument(id);
      if (!current) {
        throw new Error("Document not found");
      }
      throw new Error(`Document revision conflict: expected ${expectedRevision}, current ${current.revision}`);
    }
    const document = this.getDocument(id);
    if (!document) {
      throw new Error("Document not found after save");
    }
    return document;
  }

  listAnnotations(documentId: string): Annotation[] {
    const rows = this.database
      .prepare("SELECT * FROM annotations WHERE document_id = ? ORDER BY created_at")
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

  deleteAnnotation(id: string): boolean {
    return this.database.prepare("DELETE FROM annotations WHERE id = ?").run(id).changes === 1;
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
         SELECT ?, ?, id, ?, ?, ?, ? FROM documents WHERE id = ? AND project_id = ?`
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
      this.database.exec("BEGIN IMMEDIATE;");
      try {
        this.database.exec(migration.sql);
        this.database
          .prepare("INSERT INTO migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, new Date().toISOString());
        this.database.exec(`PRAGMA user_version = ${migration.version};`);
        this.database.exec("COMMIT;");
      } catch (error) {
        this.database.exec("ROLLBACK;");
        throw error;
      }
    }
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
      this.database.prepare("INSERT INTO projects (id, title, created_at) VALUES (?, ?, ?)").run(projectId, "未命名项目", now);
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
    return { id: row.id, title: row.title, createdAt: row.created_at };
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
