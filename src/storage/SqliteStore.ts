import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Annotation, AuthorIntent, AuthorTag, IntentDraft, TagDraft, TextAnchor } from "../domain/annotation";
import { emptyDocumentContent, type Document, type DocumentContent } from "../domain/document";
import type { Project, ProjectData } from "../domain/project";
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
      annotations: annotationRows.map((row) => this.toAnnotation(row))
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

  saveTag(projectId: string, draft: TagDraft): AuthorTag {
    return this.saveAnnotation(projectId, draft, "author-note") as AuthorTag;
  }

  deleteAnnotation(id: string): boolean {
    return this.database.prepare("DELETE FROM annotations WHERE id = ?").run(id).changes === 1;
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
}
