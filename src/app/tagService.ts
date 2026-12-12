import type { Annotation, AuthorTag, TextAnchor, TrashedAnnotation } from "../domain/annotation";
import { manuscriptSelectionMatches } from "../domain/manuscript";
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
    if (!manuscriptSelectionMatches(document.content, input.selection)) {
      throw new Error("Selection does not match the saved document");
    }
    const anchor: TextAnchor = { documentId: document.id, revision: document.revision, ...input.selection };
    return this.store.saveTag(document.projectId, { text: input.text.trim(), anchor });
  }

  update(projectId: string, id: string, text: string): Annotation {
    return this.store.updateAnnotation(projectId, id, text);
  }

  delete(projectId: string, id: string): void {
    if (!this.store.deleteAnnotation(projectId, id)) {
      throw new Error("Annotation not found");
    }
  }

  listTrash(projectId: string): TrashedAnnotation[] {
    return this.store.listTrashedAnnotations(projectId);
  }

  restore(projectId: string, id: string): Annotation {
    const trashed = this.listTrash(projectId).find((annotation) => annotation.id === id);
    if (!trashed) throw new Error("Annotation not found in trash");
    return this.store.restoreAnnotation(projectId, id);
  }
}
