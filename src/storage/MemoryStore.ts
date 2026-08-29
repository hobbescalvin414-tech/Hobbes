import { randomUUID } from "node:crypto";
import type { Annotation, AuthorIntent, AuthorTag, IntentDraft, TagDraft } from "../domain/annotation";
import { emptyDocumentContent, type Document, type DocumentContent } from "../domain/document";
import type { Project, ProjectData } from "../domain/project";
import type { Store } from "./Store";

export class MemoryStore implements Store {
  private readonly project: Project;
  private readonly documents: Document[];
  private readonly annotations: Annotation[] = [];

  constructor() {
    const now = new Date().toISOString();
    this.project = { id: randomUUID(), title: "未命名项目", createdAt: now };
    this.documents = [
      {
        id: randomUUID(),
        projectId: this.project.id,
        kind: "chapter",
        title: "第一章",
        order: 0,
        content: emptyDocumentContent(),
        revision: 1,
        updatedAt: now
      }
    ];
  }

  openProject(): ProjectData {
    return {
      project: structuredClone(this.project),
      documents: structuredClone(this.documents),
      annotations: structuredClone(this.annotations)
    };
  }

  getDocument(id: string): Document | null {
    const document = this.documents.find((item) => item.id === id);
    return document ? structuredClone(document) : null;
  }

  saveDocument(id: string, content: DocumentContent, expectedRevision: number): Document {
    const document = this.documents.find((item) => item.id === id);
    if (!document) {
      throw new Error("Document not found");
    }
    if (document.revision !== expectedRevision) {
      throw new Error(`Document revision conflict: expected ${expectedRevision}, current ${document.revision}`);
    }
    document.content = structuredClone(content);
    document.revision += 1;
    document.updatedAt = new Date().toISOString();
    return structuredClone(document);
  }

  listAnnotations(documentId: string): Annotation[] {
    return structuredClone(this.annotations.filter((item) => item.documentId === documentId));
  }

  saveIntent(projectId: string, draft: IntentDraft): AuthorIntent {
    return this.saveAnnotation(projectId, draft, "author-intent") as AuthorIntent;
  }

  saveTag(projectId: string, draft: TagDraft): AuthorTag {
    return this.saveAnnotation(projectId, draft, "author-note") as AuthorTag;
  }

  deleteAnnotation(id: string): boolean {
    const index = this.annotations.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.annotations.splice(index, 1);
    return true;
  }

  private saveAnnotation(
    projectId: string,
    draft: IntentDraft | TagDraft,
    kind: "author-intent" | "author-note"
  ): Annotation {
    const document = this.documents.find((item) => item.id === draft.anchor.documentId);
    if (!document || document.projectId !== projectId) {
      throw new Error("Document not found in project");
    }
    const annotation: Annotation = {
      id: randomUUID(),
      projectId,
      documentId: document.id,
      kind,
      text: draft.text,
      anchor: structuredClone(draft.anchor),
      createdAt: new Date().toISOString()
    };
    this.annotations.push(annotation);
    return structuredClone(annotation);
  }

  close(): void {}
}
