import type { NewProject, TrashedProject } from "../domain/project";
import type { WritingDay } from "../domain/writingActivity";
import type { Annotation, AuthorTag, TagDraft, TrashedAnnotation } from "../domain/annotation";
import type { Document, DocumentContent, DocumentRecovery, TrashedDocument } from "../domain/document";
import type { ProjectData, ProjectStructureResult, ProjectSummary } from "../domain/project";
import type { EditorPreferences } from "../domain/preferences";
import type { InvocationRecord } from "../domain/invocation";
import type { StoryInfo } from "../domain/storyInfo";
import type { CommitMemoryChangesInput, MemoryCommitResult, MemoryDirectorySnapshot } from "../domain/memoryFiles";
import type { CruiseSettings, CruiseState, CruiseTaskState, CruiseMode } from "../domain/cruise";

import type { ReviewReportStore } from "./ReviewReportStore";

export class DocumentRevisionConflict extends Error {
  constructor(expectedRevision: number, readonly current: Document) {
    super(`Document revision conflict: expected ${expectedRevision}, current ${current.revision}`);
  }
}

export interface Store extends ReviewReportStore {
  listProjects(): ProjectSummary[];
  listTrashedProjects(): TrashedProject[];
  renameProject(projectId: string, title: string): void;
  trashProject(projectId: string): void;
  restoreProject(projectId: string): void;
  deleteProject(projectId: string): void;
  writingActivity(): WritingDay[];
  getProject(projectId: string): ProjectData;
  createProject(input: NewProject): ProjectData;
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
  recoveryDocumentIds(projectId: string): string[];
  saveDocumentRecovery(documentId: string, baseRevision: number, content: DocumentContent): DocumentRecovery;
  deleteDocumentRecovery(documentId: string): void;
  listAnnotations(documentId: string): Annotation[];
  saveTag(projectId: string, draft: TagDraft): AuthorTag;
  updateAnnotation(projectId: string, id: string, text: string): Annotation;
  deleteAnnotation(projectId: string, id: string): boolean;
  listTrashedAnnotations(projectId: string): TrashedAnnotation[];
  restoreAnnotation(projectId: string, id: string): Annotation;
  getMemoryDirectory(projectId: string): MemoryDirectorySnapshot;
  commitMemoryChanges(input: CommitMemoryChangesInput): MemoryCommitResult;
  getCruiseSettings(projectId: string): CruiseSettings;
  updateCruiseSettings(projectId: string, mode: CruiseMode, confirmed?: boolean, intervalMinutes?: number): CruiseSettings;
  getCruiseState(projectId: string): CruiseState;
  saveCruiseState(state: CruiseState): void;
  getCruiseTaskState(projectId: string, taskId: string): CruiseTaskState | undefined;
  saveCruiseTaskState(state: CruiseTaskState): void;
  recordInvocation(record: InvocationRecord): void;
  listInvocations(projectId: string): InvocationRecord[];
  close(): void;
}
