import type { ReviewReport } from "../domain/reviewReport";
import { MemoryReviewReportStore } from "./ReviewReportStore";
import { randomUUID } from "node:crypto";
import { untitled, type NewProject, type TrashedProject } from "../domain/project";
import type { Annotation, AuthorTag, TagDraft, TrashedAnnotation } from "../domain/annotation";
import { emptyDocumentContent, getDocumentText, type Document, type DocumentContent, type DocumentRecovery, type TrashedDocument } from "../domain/document";
import type { Project, ProjectData, ProjectStructureResult, ProjectSummary } from "../domain/project";
import type { StoryInfo } from "../domain/storyInfo";
import type { EditorPreferences } from "../domain/preferences";
import { defaultEditorPreferences } from "../domain/preferences";
import { localDay, writingScore, type WritingDay } from "../domain/writingActivity";
import { countManuscriptWords } from "../domain/wordCount";
import type { InvocationRecord } from "../domain/invocation";
import type { CommitMemoryChangesInput, MemoryCommitResult, MemoryDirectorySnapshot } from "../domain/memoryFiles";
import type { CruiseMode, CruiseSettings, CruiseState, CruiseTaskState } from "../domain/cruise";
import { InMemoryMemoryFileStore } from "./MemoryFileStore";
import { DocumentRevisionConflict, type Store } from "./Store";

export class MemoryStore implements Store {
  private readonly reviewReports = new MemoryReviewReportStore((id) => { this.projectFor(id); });
  private readonly projects: Project[] = [];
  private readonly trash = new Map<string, { project: Project; deletedAt: string }>();
  private readonly storyInfo: StoryInfo[] = [];
  private readonly documents: Array<Document & { status: "active" | "trashed"; deletedAt?: string }> = [];
  private readonly annotations: Array<Annotation & { status: "active" | "trashed"; deletedAt?: string }> = [];
  private readonly invocations: InvocationRecord[] = [];
  private readonly memoryFiles = new InMemoryMemoryFileStore();
  private readonly writing = new Map<string, Map<string, { baseline: DocumentContent; score: number }>>();
  private readonly recoveries = new Map<string, DocumentRecovery>();
  private readonly cruiseSettings = new Map<string, CruiseSettings>();
  private readonly cruiseStates = new Map<string, CruiseState>();
  private readonly cruiseTaskStates = new Map<string, CruiseTaskState>();
  private editorPreferences = defaultEditorPreferences();
  private lastOpenedProjectId: string | null = null;

  constructor(initialProjects?: readonly ProjectData[]) {
    if (initialProjects) {
      for (const data of initialProjects) {
        this.projects.push({ ...data.project, title: data.storyInfo.title.trim() || data.project.title });
        this.storyInfo.push(structuredClone(data.storyInfo));
        this.documents.push(...structuredClone(data.documents).map((document) => ({ ...document, status: "active" as const })));
        this.annotations.push(...structuredClone(data.annotations).map((annotation) => ({ ...annotation, status: "active" as const })));
        this.memoryFiles.initializeProject(data.project.id, data.memory);
        this.initializeCruise(data.project.id, data.project.updatedAt);
      }
      return;
    }
    const now = new Date().toISOString();
    const project: Project = {
      id: randomUUID(),
      title: untitled,
      manuscriptMode: "chapters",
      structureRevision: 1,
      createdAt: now,
      updatedAt: now
    };
    this.projects.push(project);
    this.storyInfo.push({ projectId: project.id, title: "", description: "", revision: 1, updatedAt: now });
    this.documents.push({
      id: randomUUID(),
      projectId: project.id,
      kind: "chapter",
      title: "第一章",
      order: 0,
      content: emptyDocumentContent(),
      revision: 1,
      updatedAt: now,
      status: "active"
    });
    this.memoryFiles.initializeProject(project.id);
    this.initializeCruise(project.id, now);
  }

  writingActivity(): WritingDay[] {
    return [...this.writing].reverse().map(([day, documents]) => ({
      day, score: [...documents.values()].reduce((sum, entry) => sum + entry.score, 0)
    })).filter(entry => entry.score > 0).slice(0, 371);
  }

  listProjects(): ProjectSummary[] {
    return [...this.projects]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
      .map((project) => ({
        id: project.id,
        projectTitle: project.title,
        manuscriptMode: project.manuscriptMode,
        wordCount: this.documents
          .filter((document) => document.projectId === project.id && document.status === "active")
          .reduce((total, document) => total + countManuscriptWords(getDocumentText(document.content)), 0),
        updatedAt: project.updatedAt
      }));
  }

  listTrashedProjects(): TrashedProject[] {
    return [...this.trash.values()].reverse().map(({ project, deletedAt }) => ({
      id: project.id, projectTitle: project.title, deletedAt
    }));
  }

  renameProject(projectId: string, title: string): void {
    const story = this.storyInfoFor(projectId);
    if (story.title !== title) {
      this.updateStoryInfo({ projectId, title, description: story.description, expectedRevision: story.revision });
    }
  }

  trashProject(projectId: string): void {
    const project = this.projectFor(projectId);
    this.projects.splice(this.projects.indexOf(project), 1);
    this.trash.set(projectId, { project, deletedAt: new Date().toISOString() });
    if (this.lastOpenedProjectId === projectId) this.lastOpenedProjectId = null;
  }

  restoreProject(projectId: string): void {
    const entry = this.trash.get(projectId);
    if (!entry) return;
    this.projects.push(entry.project);
    this.trash.delete(projectId);
  }

  deleteProject(projectId: string): void {
    if (!this.trash.delete(projectId)) throw new Error("作品不在回收站");
    for (const doc of this.documents) {
      if (doc.projectId !== projectId) continue;
      this.recoveries.delete(doc.id);
      for (const records of this.writing.values()) {
        const record = records.get(doc.id);
        if (record) record.baseline = emptyDocumentContent();
      }
    }
    for (const rows of [this.documents, this.storyInfo, this.annotations, this.invocations]) {
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i].projectId === projectId) rows.splice(i, 1);
    }
    this.reviewReports.deleteProject(projectId);
    this.memoryFiles.deleteProject(projectId);
    this.cruiseSettings.delete(projectId);
    this.cruiseStates.delete(projectId);
    for (const [key, state] of this.cruiseTaskStates) if (state.projectId === projectId) this.cruiseTaskStates.delete(key);
  }

  getProject(projectId: string): ProjectData {
    const project = this.projectFor(projectId);
    return {
      ...this.structureResult(project),
      storyInfo: structuredClone(this.storyInfoFor(projectId)),
      annotations: this.annotations.filter((annotation) => annotation.projectId === projectId && annotation.status === "active" && this.isDocumentActive(annotation.documentId)).map((annotation) => this.publicAnnotation(annotation)),
      memory: this.getMemoryDirectory(projectId)
    };
  }

  createProject(input: NewProject): ProjectData {
    const now = new Date().toISOString();
    const project: Project = {
      id: randomUUID(),
      title: input.projectTitle || untitled,
      manuscriptMode: input.template,
      structureRevision: 1,
      createdAt: now,
      updatedAt: now
    };
    this.projects.push(project);
    this.storyInfo.push({ projectId: project.id, title: input.projectTitle, description: "", revision: 1, updatedAt: now });
    const documents = input.documents ?? [{ title: "", content: emptyDocumentContent() }];
    documents.forEach(({ title, content }, order) => this.documents.push({
      id: randomUUID(), projectId: project.id, kind: "chapter", title, order,
      content: structuredClone(content), revision: 1, updatedAt: now, status: "active"
    }));
    this.memoryFiles.initializeProject(project.id);
    this.initializeCruise(project.id, now);
    return this.getProject(project.id);
  }

  getCruiseSettings(projectId: string): CruiseSettings {
    this.projectFor(projectId);
    return structuredClone(this.cruiseSettings.get(projectId)!);
  }

  updateCruiseSettings(projectId: string, mode: CruiseMode, confirmed = false, intervalMinutes?: number): CruiseSettings {
    this.projectFor(projectId);
    const previous = this.cruiseSettings.get(projectId)!;
    if (mode === "quiet" && !previous.confirmedAt && !confirmed) throw new Error("Cruise disclosure confirmation is required");
    const updatedAt = new Date().toISOString();
    const nextInterval = intervalMinutes ?? previous.intervalMinutes;
    if (!Number.isInteger(nextInterval) || nextInterval < 1) throw new Error("Cruise interval must be a positive whole number of minutes");
    const value = { projectId, mode, intervalMinutes: nextInterval, confirmedAt: confirmed ? updatedAt : previous.confirmedAt, updatedAt };
    this.cruiseSettings.set(projectId, value);
    return structuredClone(value);
  }

  getCruiseState(projectId: string): CruiseState {
    this.projectFor(projectId);
    return structuredClone(this.cruiseStates.get(projectId)!);
  }

  saveCruiseState(state: CruiseState): void {
    this.projectFor(state.projectId);
    this.cruiseStates.set(state.projectId, structuredClone(state));
  }

  getCruiseTaskState(projectId: string, taskId: string): CruiseTaskState | undefined {
    this.projectFor(projectId);
    const value = this.cruiseTaskStates.get(`${projectId}:${taskId}`);
    return value ? structuredClone(value) : undefined;
  }

  saveCruiseTaskState(state: CruiseTaskState): void {
    this.projectFor(state.projectId);
    const key = `${state.projectId}:${state.taskId}`;
    const next = structuredClone(state);
    next.baseline ??= this.cruiseTaskStates.get(key)?.baseline;
    this.cruiseTaskStates.set(key, next);
  }

  createDocument(input: { projectId: string; afterDocumentId: string; expectedStructureRevision: number }): ProjectStructureResult {
    const project = this.checkStructure(input.projectId, input.expectedStructureRevision);
    if (project.manuscriptMode === "single") throw new Error("Single-manuscript projects cannot create chapters");
    const after = this.documents.find((document) => document.id === input.afterDocumentId && document.projectId === input.projectId && document.status === "active");
    if (!after) throw new Error("Document not found in project");
    for (const document of this.documents) {
      if (document.projectId === input.projectId && document.status === "active" && document.order > after.order) document.order += 1;
    }
    const now = new Date().toISOString();
    this.documents.push({
      id: randomUUID(), projectId: input.projectId, kind: "chapter", title: "", order: after.order + 1,
      content: emptyDocumentContent(), revision: 1, updatedAt: now, status: "active"
    });
    project.structureRevision += 1;
    project.updatedAt = now;
    return this.structureResult(project);
  }

  renameDocument(input: { projectId: string; documentId: string; title: string; expectedStructureRevision: number }): ProjectStructureResult {
    const project = this.checkStructure(input.projectId, input.expectedStructureRevision);
    const document = this.documents.find((item) => item.id === input.documentId && item.projectId === input.projectId && item.status === "active");
    if (!document) throw new Error("Document not found in project");
    if (document.title !== input.title) {
      const now = new Date().toISOString();
      document.title = input.title;
      project.structureRevision += 1;
      project.updatedAt = now;
    }
    return this.structureResult(project);
  }

  listTrashedDocuments(projectId: string): TrashedDocument[] {
    this.projectFor(projectId);
    return this.documents
      .filter((document) => document.projectId === projectId && document.status === "trashed" && document.deletedAt)
      .sort((left, right) => right.deletedAt!.localeCompare(left.deletedAt!) || left.id.localeCompare(right.id))
      .map((document) => ({ ...this.publicDocument(document), deletedAt: document.deletedAt! }));
  }

  moveDocumentToTrash(input: { projectId: string; documentId: string; expectedStructureRevision: number }): ProjectStructureResult {
    const project = this.checkStructure(input.projectId, input.expectedStructureRevision);
    if (project.manuscriptMode === "single") throw new Error("Single-manuscript projects cannot trash their document");
    const document = this.documents.find((item) => item.id === input.documentId && item.projectId === input.projectId && item.status === "active");
    if (!document) throw new Error("Active document not found in project");
    if (this.documents.filter((item) => item.projectId === input.projectId && item.status === "active").length <= 1) {
      throw new Error("A chapter project must keep at least one active document");
    }
    if (this.recoveries.has(document.id)) throw new Error("Document has unresolved recovery");
    const now = new Date().toISOString();
    document.status = "trashed";
    document.deletedAt = now;
    project.structureRevision += 1;
    project.updatedAt = now;
    return this.structureResult(project);
  }

  restoreDocument(input: { projectId: string; documentId: string; expectedStructureRevision: number }): ProjectStructureResult {
    const project = this.checkStructure(input.projectId, input.expectedStructureRevision);
    const document = this.documents.find((item) => item.id === input.documentId && item.projectId === input.projectId && item.status === "trashed");
    if (!document) throw new Error("Trashed document not found in project");
    if (this.documents.some((item) => item.projectId === input.projectId && item.status === "active" && item.order === document.order)) {
      for (const item of this.documents) {
        if (item.projectId === input.projectId && item.status === "active" && item.order >= document.order) item.order += 1;
      }
    }
    const now = new Date().toISOString();
    document.status = "active";
    delete document.deletedAt;
    project.structureRevision += 1;
    project.updatedAt = now;
    return this.structureResult(project);
  }

  updateStoryInfo(input: { projectId: string; title: string; description: string; expectedRevision: number }): StoryInfo {
    const project = this.projectFor(input.projectId);
    const storyInfo = this.storyInfoFor(input.projectId);
    if (storyInfo.revision !== input.expectedRevision) throw new Error("Story info revision conflict");
    storyInfo.title = input.title;
    storyInfo.description = input.description;
    storyInfo.revision += 1;
    storyInfo.updatedAt = new Date().toISOString();
    project.title = input.title || untitled;
    project.updatedAt = storyInfo.updatedAt;
    return structuredClone(storyInfo);
  }

  getEditorPreferences(): EditorPreferences {
    return structuredClone(this.editorPreferences);
  }

  updateEditorPreferences(value: EditorPreferences): EditorPreferences {
    this.editorPreferences = structuredClone(value);
    return this.getEditorPreferences();
  }

  getLastOpenedProjectId(): string | null {
    return this.lastOpenedProjectId;
  }

  setLastOpenedProjectId(projectId: string): void {
    this.projectFor(projectId);
    this.lastOpenedProjectId = projectId;
  }

  openProject(): ProjectData {
    const project = [...this.projects].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))[0];
    if (!project) throw new Error("Project not found");
    return this.getProject(project.id);
  }

  getDocument(id: string): Document | null {
    const document = this.documents.find((item) => item.id === id && item.status === "active" && !this.trash.has(item.projectId));
    return document ? this.publicDocument(document) : null;
  }

  saveDocument(id: string, content: DocumentContent, expectedRevision: number): Document {
    const document = this.documents.find((item) => item.id === id && item.status === "active" && !this.trash.has(item.projectId));
    if (!document) {
      throw new Error("Document not found");
    }
    if (document.revision !== expectedRevision) {
      throw new DocumentRevisionConflict(expectedRevision, this.publicDocument(document));
    }
    const now = new Date();
    const day = localDay(now);
    const documents = this.writing.get(day) ?? new Map();
    const baseline = documents.get(id)?.baseline ?? document.content;
    documents.set(id, { baseline, score: writingScore(baseline, content) });
    this.writing.set(day, documents);
    document.content = structuredClone(content);
    document.revision += 1;
    document.updatedAt = now.toISOString();
    this.projectFor(document.projectId).updatedAt = document.updatedAt;
    return this.publicDocument(document);
  }

  getDocumentRecovery(documentId: string): DocumentRecovery | null {
    const recovery = this.recoveries.get(documentId);
    return recovery ? structuredClone(recovery) : null;
  }

  recoveryDocumentIds(projectId: string): string[] {
    return this.documents.filter((document) => document.projectId === projectId && document.status === "active" && this.recoveries.has(document.id))
      .map((document) => document.id);
  }

  saveDocumentRecovery(documentId: string, baseRevision: number, content: DocumentContent): DocumentRecovery {
    if (!this.documents.some((document) => document.id === documentId && document.status === "active")) throw new Error("Document not found");
    const recovery = { documentId, baseRevision, content: structuredClone(content), updatedAt: new Date().toISOString() };
    this.recoveries.set(documentId, recovery);
    return structuredClone(recovery);
  }

  deleteDocumentRecovery(documentId: string): void {
    this.recoveries.delete(documentId);
  }

  listAnnotations(documentId: string): Annotation[] {
    if (!this.isDocumentActive(documentId)) return [];
    return this.annotations.filter((item) => item.documentId === documentId && item.status === "active").map((annotation) => this.publicAnnotation(annotation));
  }

  saveTag(projectId: string, draft: TagDraft): AuthorTag {
    return this.saveAnnotation(projectId, draft, "author-note") as AuthorTag;
  }

  updateAnnotation(projectId: string, id: string, text: string): Annotation {
    const item = this.annotations.find((a) => a.projectId === projectId && a.id === id && a.status === "active");
    if (!item || !this.isDocumentActive(item.documentId)) throw new Error("批注已移除。");
    item.text = text;
    return this.publicAnnotation(item);
  }

  deleteAnnotation(projectId: string, id: string): boolean {
    this.projectFor(projectId);
    const annotation = this.annotations.find((item) => item.id === id && item.projectId === projectId && item.status === "active");
    if (!annotation || !this.isDocumentActive(annotation.documentId)) return false;
    annotation.status = "trashed";
    annotation.deletedAt = new Date().toISOString();
    return true;
  }

  listTrashedAnnotations(projectId: string): TrashedAnnotation[] {
    this.projectFor(projectId);
    return this.annotations
      .filter((annotation) => annotation.projectId === projectId && annotation.status === "trashed" && annotation.deletedAt)
      .sort((left, right) => right.deletedAt!.localeCompare(left.deletedAt!) || left.id.localeCompare(right.id))
      .map((annotation) => ({ ...this.publicAnnotation(annotation), deletedAt: annotation.deletedAt! }));
  }

  restoreAnnotation(projectId: string, id: string): Annotation {
    this.projectFor(projectId);
    const annotation = this.annotations.find((item) => item.id === id && item.projectId === projectId && item.status === "trashed");
    if (!annotation) throw new Error("Trashed annotation not found in project");
    if (!this.isDocumentActive(annotation.documentId)) throw new Error("Cannot restore an annotation while its document is trashed");
    annotation.status = "active";
    delete annotation.deletedAt;
    return this.publicAnnotation(annotation);
  }

  getMemoryDirectory(projectId: string): MemoryDirectorySnapshot {
    this.projectFor(projectId);
    return this.memoryFiles.getMemoryDirectory(projectId);
  }

  commitMemoryChanges(input: CommitMemoryChangesInput): MemoryCommitResult {
    this.projectFor(input.projectId);
    return this.memoryFiles.commitMemoryChanges(input);
  }

  listReviewReports(projectId: string): ReviewReport[] { return this.reviewReports.listReviewReports(projectId); }
  getReviewReport(projectId: string, id: string): ReviewReport | null { return this.reviewReports.getReviewReport(projectId, id); }
  saveReviewReport(report: ReviewReport): ReviewReport { return this.reviewReports.saveReviewReport(report); }
  deleteReviewReport(projectId: string, id: string): boolean { return this.reviewReports.deleteReviewReport(projectId, id); }

  recordInvocation(record: InvocationRecord): void {
    this.projectFor(record.projectId);
    this.invocations.push(structuredClone(record));
  }

  listInvocations(projectId: string): InvocationRecord[] {
    this.projectFor(projectId);
    return structuredClone(this.invocations.filter((record) => record.projectId === projectId));
  }

  private saveAnnotation(
    projectId: string,
    draft: TagDraft,
    kind: "author-note"
  ): Annotation {
    const document = this.documents.find((item) => item.id === draft.anchor.documentId && item.status === "active");
    if (!document || document.projectId !== projectId) {
      throw new Error("Document not found in project");
    }
    const annotation: Annotation & { status: "active" } = {
      id: randomUUID(),
      projectId,
      documentId: document.id,
      kind,
      text: draft.text,
      anchor: structuredClone(draft.anchor),
      createdAt: new Date().toISOString(),
      status: "active"
    };
    this.annotations.push(annotation);
    return this.publicAnnotation(annotation);
  }

  private projectFor(projectId: string): Project {
    const project = this.projects.find((item) => item.id === projectId);
    if (!project) throw new Error("Project not found");
    return project;
  }

  private storyInfoFor(projectId: string): StoryInfo {
    const storyInfo = this.storyInfo.find((item) => item.projectId === projectId);
    if (!storyInfo) throw new Error("Story info not found");
    return storyInfo;
  }

  private checkStructure(projectId: string, expectedRevision: number): Project {
    const project = this.projectFor(projectId);
    if (project.structureRevision !== expectedRevision) throw new Error("Project structure revision conflict");
    return project;
  }

  private structureResult(project: Project): ProjectStructureResult {
    return {
      project: structuredClone(project),
      documents: this.documents.filter((document) => document.projectId === project.id && document.status === "active").sort((a, b) => a.order - b.order).map((document) => this.publicDocument(document))
    };
  }

  private isDocumentActive(documentId: string): boolean {
    return this.documents.some((document) => document.id === documentId && document.status === "active");
  }

  private publicDocument(document: Document & { status: "active" | "trashed"; deletedAt?: string }): Document {
    return structuredClone({
      id: document.id, projectId: document.projectId, kind: document.kind, title: document.title,
      order: document.order, content: document.content, revision: document.revision, updatedAt: document.updatedAt
    });
  }

  private publicAnnotation(annotation: Annotation & { status: "active" | "trashed"; deletedAt?: string }): Annotation {
    return structuredClone({
      id: annotation.id, projectId: annotation.projectId, documentId: annotation.documentId,
      kind: annotation.kind, text: annotation.text, anchor: annotation.anchor, createdAt: annotation.createdAt
    });
  }

  close(): void {}

  private initializeCruise(projectId: string, now: string): void {
    this.cruiseSettings.set(projectId, { projectId, mode: "off", intervalMinutes: 5, updatedAt: now });
    this.cruiseStates.set(projectId, { projectId, lastStatus: "disabled", sessionRunCount: 0 });
  }
}
