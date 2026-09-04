import type { Document, DocumentContent, DocumentRecovery, SaveDocumentResult, TrashedDocument } from "../domain/document";
import type { ProjectStructureResult } from "../domain/project";
import type { Store } from "../storage/Store";

export class DocumentService {
  constructor(private readonly store: Store) {}

  save(id: string, content: DocumentContent, expectedRevision: number, baseContent?: DocumentContent): SaveDocumentResult {
    try {
      return { status: "saved", document: this.store.saveDocument(id, content, expectedRevision) };
    } catch (cause) {
      if (!(cause instanceof Error) || !cause.message.includes("revision conflict")) throw cause;
      const current = this.store.getDocument(id);
      if (!current) throw new Error("Document not found", { cause });
      if (sameContent(current.content, content)) return { status: "saved", document: current };
      if (baseContent && sameContent(current.content, baseContent)) {
        return { status: "saved", document: this.store.saveDocument(id, content, current.revision) };
      }
      return { status: "recovered", document: current, recovery: this.store.saveDocumentRecovery(id, expectedRevision, content) };
    }
  }

  get(id: string): Document | null { return this.store.getDocument(id); }

  recovery(projectId: string, id: string): DocumentRecovery | null {
    this.projectDocument(projectId, id);
    return this.store.getDocumentRecovery(id);
  }
  resolveRecovery(projectId: string, id: string, action: "use-recovery" | "discard-recovery", expectedRevision: number): Document {
    this.projectDocument(projectId, id);
    const recovery = this.store.getDocumentRecovery(id);
    if (!recovery) throw new Error("Document recovery not found");
    const document = action === "use-recovery" ? this.store.saveDocument(id, recovery.content, expectedRevision) : this.store.getDocument(id);
    if (!document) throw new Error("Document not found");
    this.store.deleteDocumentRecovery(id);
    return document;
  }

  create(projectId: string, afterDocumentId: string, expectedStructureRevision: number): ProjectStructureResult {
    return this.store.createDocument({ projectId, afterDocumentId, expectedStructureRevision });
  }

  rename(projectId: string, documentId: string, title: string, expectedStructureRevision: number): ProjectStructureResult {
    return this.store.renameDocument({ projectId, documentId, title, expectedStructureRevision });
  }

  listTrash(projectId: string): TrashedDocument[] {
    return this.store.listTrashedDocuments(projectId);
  }

  moveToTrash(projectId: string, documentId: string, expectedStructureRevision: number): ProjectStructureResult {
    return this.store.moveDocumentToTrash({ projectId, documentId, expectedStructureRevision });
  }

  restore(projectId: string, documentId: string, expectedStructureRevision: number): ProjectStructureResult {
    return this.store.restoreDocument({ projectId, documentId, expectedStructureRevision });
  }

  private projectDocument(projectId: string, documentId: string): Document {
    const document = this.store.getDocument(documentId);
    if (!document || document.projectId !== projectId) throw new Error("Document not found in project");
    return document;
  }
}

function sameContent(left: DocumentContent, right: DocumentContent): boolean { return JSON.stringify(left) === JSON.stringify(right); }
