import type { Annotation, AuthorIntent, IntentDraft } from "../domain/annotation";
import type { Document, DocumentContent } from "../domain/document";
import type { ProjectData } from "../domain/project";

export interface Store {
  openProject(): ProjectData;
  getDocument(id: string): Document | null;
  saveDocument(id: string, content: DocumentContent): Document;
  listAnnotations(documentId: string): Annotation[];
  saveIntent(projectId: string, draft: IntentDraft): AuthorIntent;
  close(): void;
}
