import type { AuthorTag, TextAnchor } from "../domain/annotation";
import { getDocumentText } from "../domain/document";
import type { Store } from "../storage/Store";

export type TagInput = {
  documentId: string;
  text: string;
  selection: {
    from: number;
    to: number;
    quote: string;
  };
};

export class TagService {
  constructor(private readonly store: Store) {}

  add(input: TagInput): AuthorTag {
    const document = this.store.getDocument(input.documentId);
    if (!document) {
      throw new Error("Document not found");
    }
    if (!getDocumentText(document.content).includes(input.selection.quote)) {
      throw new Error("Selection does not match the saved document");
    }
    const anchor: TextAnchor = { documentId: document.id, revision: document.revision, ...input.selection };
    return this.store.saveTag(document.projectId, { text: input.text.trim(), anchor });
  }

  delete(id: string): void {
    if (!this.store.deleteAnnotation(id)) {
      throw new Error("Annotation not found");
    }
  }
}
