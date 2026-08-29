import type { Annotation, AuthorIntent, AuthorTag, IntentDraft, TagDraft } from "../domain/annotation";
import type { Document, DocumentContent } from "../domain/document";
import type { ProjectData } from "../domain/project";

export interface Store {
  openProject(): ProjectData;
  getDocument(id: string): Document | null;
  saveDocument(id: string, content: DocumentContent, expectedRevision: number): Document;
  listAnnotations(documentId: string): Annotation[];
  saveIntent(projectId: string, draft: IntentDraft): AuthorIntent;
  saveTag(projectId: string, draft: TagDraft): AuthorTag;
  deleteAnnotation(id: string): boolean;
  close(): void;
}
