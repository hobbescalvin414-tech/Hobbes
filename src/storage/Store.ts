import type { Annotation, AuthorIntent, AuthorTag, IntentDraft, TagDraft } from "../domain/annotation";
import type { Document, DocumentContent } from "../domain/document";
import type { ProjectData } from "../domain/project";
import type { InvocationRecord } from "../domain/invocation";
import type { ProjectMemoryCandidate, ProjectMemorySnapshot, ProjectMemoryUpdate } from "../domain/memory";

export interface Store {
  openProject(): ProjectData;
  getDocument(id: string): Document | null;
  saveDocument(id: string, content: DocumentContent, expectedRevision: number): Document;
  listAnnotations(documentId: string): Annotation[];
  saveIntent(projectId: string, draft: IntentDraft): AuthorIntent;
  saveIntentWithMemory(
    projectId: string,
    draft: IntentDraft,
    candidate: ProjectMemoryCandidate | null
  ): { intent: AuthorIntent; memoryUpdate?: ProjectMemoryUpdate; memory: ProjectMemorySnapshot };
  saveTag(projectId: string, draft: TagDraft): AuthorTag;
  deleteAnnotation(id: string): boolean;
  getProjectMemory(projectId: string): ProjectMemorySnapshot;
  correctProjectMemory(projectId: string, id: string, statement: string, expectedGeneration: number): ProjectMemorySnapshot;
  forgetProjectMemory(projectId: string, id: string, expectedGeneration: number): ProjectMemorySnapshot;
  clearProjectMemory(projectId: string, expectedGeneration: number): ProjectMemorySnapshot;
  undoProjectMemory(projectId: string, id: string): ProjectMemorySnapshot;
  recordInvocation(record: InvocationRecord): void;
  listInvocations(projectId: string): InvocationRecord[];
  close(): void;
}
