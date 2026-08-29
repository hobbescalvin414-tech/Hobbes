import { randomUUID } from "node:crypto";
import type { Annotation, AuthorIntent, AuthorTag, IntentDraft, TagDraft } from "../domain/annotation";
import { emptyDocumentContent, type Document, type DocumentContent } from "../domain/document";
import type { Project, ProjectData } from "../domain/project";
import type { InvocationRecord } from "../domain/invocation";
import type { ProjectMemoryCandidate, ProjectMemoryItem, ProjectMemorySnapshot, ProjectMemoryUpdate } from "../domain/memory";
import type { Store } from "./Store";

export class MemoryStore implements Store {
  private readonly project: Project;
  private readonly documents: Document[];
  private readonly annotations: Annotation[] = [];
  private readonly memory: ProjectMemoryItem[] = [];
  private readonly invocations: InvocationRecord[] = [];
  private memoryGeneration = 0;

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
      annotations: structuredClone(this.annotations),
      memory: this.getProjectMemory(this.project.id)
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

  saveIntentWithMemory(
    projectId: string,
    draft: IntentDraft,
    candidate: ProjectMemoryCandidate | null
  ): { intent: AuthorIntent; memoryUpdate?: ProjectMemoryUpdate; memory: ProjectMemorySnapshot } {
    if (projectId !== this.project.id) throw new Error("Project not found");
    const document = this.documents.find((item) => item.id === draft.anchor.documentId);
    if (!document || document.projectId !== projectId || document.revision !== draft.anchor.revision) {
      throw new Error("Document changed while Stuck? was open");
    }
    if (candidate && candidate.expectedGeneration !== this.memoryGeneration) throw new Error("Project memory changed while Stuck? was open");
    if (candidate && !candidate.topicKey.trim()) throw new Error("Project memory topic must not be empty");
    const intent = this.saveIntent(projectId, draft);
    const memoryUpdate = candidate ? this.commitMemoryCandidate(projectId, candidate) : undefined;
    return { intent, memoryUpdate, memory: this.getProjectMemory(projectId) };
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

  getProjectMemory(projectId: string): ProjectMemorySnapshot {
    if (projectId !== this.project.id) throw new Error("Project not found");
    return {
      generation: this.memoryGeneration,
      items: structuredClone(this.memory.filter((item) => item.projectId === projectId && item.status === "active"))
    };
  }

  correctProjectMemory(projectId: string, id: string, statement: string, expectedGeneration: number): ProjectMemorySnapshot {
    const previous = this.activeMemory(projectId, id, expectedGeneration);
    this.commitMemoryCandidate(projectId, {
      topicKey: previous.topicKey,
      kind: previous.kind,
      statement,
      certainty: "confirmed",
      authorQuote: statement,
      sourceSessionId: "manual",
      sourceDocumentId: previous.sourceDocumentId ?? "",
      sourceRevision: previous.sourceRevision ?? 0,
      expectedGeneration
    }, "author-correction");
    return this.getProjectMemory(projectId);
  }

  forgetProjectMemory(projectId: string, id: string, expectedGeneration: number): ProjectMemorySnapshot {
    const item = this.activeMemory(projectId, id, expectedGeneration);
    item.status = "superseded";
    item.updatedAt = new Date().toISOString();
    this.memoryGeneration += 1;
    return this.getProjectMemory(projectId);
  }

  clearProjectMemory(projectId: string, expectedGeneration: number): ProjectMemorySnapshot {
    this.checkGeneration(projectId, expectedGeneration);
    const now = new Date().toISOString();
    this.memory.filter((item) => item.projectId === projectId && item.status === "active").forEach((item) => {
      item.status = "superseded";
      item.updatedAt = now;
    });
    this.memoryGeneration += 1;
    return this.getProjectMemory(projectId);
  }

  undoProjectMemory(projectId: string, id: string): ProjectMemorySnapshot {
    const item = this.memory.find((entry) => entry.id === id && entry.projectId === projectId);
    if (!item || item.status !== "active") throw new Error("Memory update is no longer active");
    item.status = "superseded";
    item.updatedAt = new Date().toISOString();
    if (item.supersedesId) {
      const previous = this.memory.find((entry) => entry.id === item.supersedesId && entry.projectId === projectId);
      if (previous && previous.supersededBy === item.id) {
        previous.status = "active";
        previous.supersededBy = undefined;
        previous.updatedAt = item.updatedAt;
      }
    }
    this.memoryGeneration += 1;
    return this.getProjectMemory(projectId);
  }

  recordInvocation(record: InvocationRecord): void {
    if (record.projectId !== this.project.id) throw new Error("Project not found");
    this.invocations.push(structuredClone(record));
  }

  listInvocations(projectId: string): InvocationRecord[] {
    if (projectId !== this.project.id) throw new Error("Project not found");
    return structuredClone(this.invocations.filter((record) => record.projectId === projectId));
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

  private activeMemory(projectId: string, id: string, expectedGeneration: number): ProjectMemoryItem {
    this.checkGeneration(projectId, expectedGeneration);
    const item = this.memory.find((entry) => entry.id === id && entry.projectId === projectId && entry.status === "active");
    if (!item) throw new Error("Active project memory not found");
    return item;
  }

  private checkGeneration(projectId: string, expectedGeneration: number): void {
    if (projectId !== this.project.id) throw new Error("Project not found");
    if (this.memoryGeneration !== expectedGeneration) throw new Error("Project memory generation conflict");
  }

  private commitMemoryCandidate(
    projectId: string,
    candidate: ProjectMemoryCandidate,
    source: ProjectMemoryItem["source"] = "stuck-author"
  ): ProjectMemoryUpdate {
    this.checkGeneration(projectId, candidate.expectedGeneration);
    const topicKey = candidate.topicKey.trim();
    if (!topicKey) throw new Error("Project memory topic must not be empty");
    const previous = this.memory.find((item) => item.projectId === projectId && item.status === "active" && item.topicKey === topicKey);
    const now = new Date().toISOString();
    this.memoryGeneration += 1;
    const item: ProjectMemoryItem = {
      id: randomUUID(),
      projectId,
      topicKey,
      kind: candidate.kind,
      statement: candidate.statement,
      certainty: source === "author-correction" ? "confirmed" : candidate.certainty,
      source,
      sourceQuote: candidate.authorQuote,
      sourceSessionId: source === "stuck-author" ? candidate.sourceSessionId : undefined,
      sourceDocumentId: candidate.sourceDocumentId || undefined,
      sourceRevision: candidate.sourceRevision || undefined,
      status: "active",
      supersedesId: previous?.id,
      lastConfirmedAt: now,
      generation: this.memoryGeneration,
      createdAt: now,
      updatedAt: now
    };
    if (previous) {
      previous.status = "superseded";
      previous.supersededBy = item.id;
      previous.updatedAt = now;
    }
    this.memory.push(item);
    return { item: structuredClone(item), previousItemId: previous?.id };
  }

  close(): void {}
}
