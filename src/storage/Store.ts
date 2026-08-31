import type { Annotation, AuthorIntent, AuthorTag, IntentDraft, TagDraft, TrashedAnnotation } from "../domain/annotation";
import type { Document, DocumentContent, DocumentRecovery, TrashedDocument } from "../domain/document";
import type { ProjectData, ProjectStructureResult, ProjectSummary } from "../domain/project";
import type { ManuscriptMode } from "../domain/project";
import type { EditorPreferences } from "../domain/preferences";
import type { InvocationRecord } from "../domain/invocation";
import type { ProjectMemoryCandidate, ProjectMemorySnapshot, ProjectMemoryUpdate } from "../domain/memory";
import type { StoryInfo } from "../domain/storyInfo";

export interface Store {
  listProjects(): ProjectSummary[];
  getProject(projectId: string): ProjectData;
  createProject(input: { template: ManuscriptMode; projectTitle: string }): ProjectData;
  createDocument(input: { projectId: string; afterDocumentId: string; expectedStructureRevision: number }): ProjectStructureResult;
  renameDocument(input: { projectId: string; documentId: string; title: string; expectedStructureRevision: number }): ProjectStructureResult;
  listTrashedDocuments(projectId: string): TrashedDocument[];
  moveDocumentToTrash(input: { projectId: string; documentId: string; expectedStructureRevision: number }): ProjectStructureResult;
  restoreDocument(input: { projectId: string; documentId: string; expectedStructureRevision: number }): ProjectStructureResult;
  updateStoryInfo(input: { projectId: string; title: string; description: string; expectedRevision: number }): StoryInfo;
  getEditorPreferences(): EditorPreferences;
  updateEditorPreferences(value: EditorPreferences): EditorPreferences;
  getLastOpenedProjectId(): string | null;
  setLastOpenedProjectId(projectId: string): void;
  /** @deprecated Kept until the project-selection IPC batch is connected. */
  openProject(): ProjectData;
  getDocument(id: string): Document | null;
  saveDocument(id: string, content: DocumentContent, expectedRevision: number): Document;
  getDocumentRecovery(documentId: string): DocumentRecovery | null;
  saveDocumentRecovery(documentId: string, baseRevision: number, content: DocumentContent): DocumentRecovery;
  deleteDocumentRecovery(documentId: string): void;
  listAnnotations(documentId: string): Annotation[];
  saveIntent(projectId: string, draft: IntentDraft): AuthorIntent;
  saveIntentWithMemory(
    projectId: string,
    draft: IntentDraft,
    candidate: ProjectMemoryCandidate | null
  ): { intent: AuthorIntent; memoryUpdate?: ProjectMemoryUpdate; memory: ProjectMemorySnapshot };
  saveTag(projectId: string, draft: TagDraft): AuthorTag;
  deleteAnnotation(projectId: string, id: string): boolean;
  listTrashedAnnotations(projectId: string): TrashedAnnotation[];
  restoreAnnotation(projectId: string, id: string): Annotation;
  getProjectMemory(projectId: string): ProjectMemorySnapshot;
  correctProjectMemory(projectId: string, id: string, statement: string, expectedGeneration: number): ProjectMemorySnapshot;
  forgetProjectMemory(projectId: string, id: string, expectedGeneration: number): ProjectMemorySnapshot;
  clearProjectMemory(projectId: string, expectedGeneration: number): ProjectMemorySnapshot;
  undoProjectMemory(projectId: string, id: string): ProjectMemorySnapshot;
  recordInvocation(record: InvocationRecord): void;
  listInvocations(projectId: string): InvocationRecord[];
  close(): void;
}
