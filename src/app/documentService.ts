import type { Document, DocumentContent } from "../domain/document";
import type { Store } from "../storage/Store";

export class DocumentService {
  constructor(private readonly store: Store) {}

  save(id: string, content: DocumentContent, expectedRevision: number): Document {
    return this.store.saveDocument(id, content, expectedRevision);
  }
}
