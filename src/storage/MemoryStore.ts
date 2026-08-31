import { randomUUID } from "node:crypto";
import type { Annotation, AuthorIntent, AuthorTag, IntentDraft, TagDraft, TrashedAnnotation } from "../domain/annotation";
import { emptyDocumentContent, getDocumentText, type Document, type DocumentContent, type DocumentRecovery, type TrashedDocument } from "../domain/document";
import type { Project, ProjectData, ProjectStructureResult, ProjectSummary } from "../domain/project";
import type { StoryInfo } from "../domain/storyInfo";
import type { EditorPreferences } from "../domain/preferences";
import { defaultEditorPreferences } from "../domain/preferences";
import { countManuscriptWords } from "../domain/wordCount";
import type { InvocationRecord } from "../domain/invocation";
import type { ProjectMemoryCandidate, ProjectMemoryItem, ProjectMemorySnapshot, ProjectMemoryUpdate } from "../domain/memory";
import type { Store } from "./Store";

export class MemoryStore implements Store {
  private readonly projects: Project[] = [];
  private readonly storyInfo: StoryInfo[] = [];
  private readonly documents: Array<Document & { status: "active" | "trashed"; deletedAt?: string }> = [];
  private readonly annotations: Array<Annotation & { status: "active" | "trashed"; deletedAt?: string }> = [];
  private readonly memory: ProjectMemoryItem[] = [];
  private readonly invocations: InvocationRecord[] = [];
  private readonly memoryGenerations = new Map<string, number>();
  private readonly recoveries = new Map<string, DocumentRecovery>();
  private editorPreferences = defaultEditorPreferences();
  private lastOpenedProjectId: string | null = null;

  constructor(initialProjects?: readonly ProjectData[]) {
    if (initialProjects) {
      for (const data of initialProjects) {
        this.projects.push(structuredClone(data.project));
        this.storyInfo.push(structuredClone(data.storyInfo));
        this.documents.push(...structuredClone(data.documents).map((document) => ({ ...document, status: "active" as const })));
        this.annotations.push(...structuredClone(data.annotations).map((annotation) => ({ ...annotation, status: "active" as const })));
        this.memory.push(...structuredClone(data.memory.items));
        this.memoryGenerations.set(data.project.id, data.memory.generation);
      }
      return;
    }
    const now = new Date().toISOString();
    const project: Project = {
      id: randomUUID(),
      title: "未命名项目",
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
    this.memoryGenerations.set(project.id, 0);
  }

  listProjects(): ProjectSummary[] {
    return [...this.projects]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
      .map((project) => ({
        id: project.id,
        projectTitle: project.title,
        novelTitle: this.storyInfoFor(project.id).title,
        manuscriptMode: project.manuscriptMode,
        wordCount: this.documents
          .filter((document) => document.projectId === project.id && document.status === "active")
          .reduce((total, document) => total + countManuscriptWords(getDocumentText(document.content)), 0),
        updatedAt: project.updatedAt
      }));
  }

  getProject(projectId: string): ProjectData {
    const project = this.projectFor(projectId);
    return {
      project: structuredClone(project),
      storyInfo: structuredClone(this.storyInfoFor(projectId)),
      documents: this.documents.filter((document) => document.projectId === projectId && document.status === "active").sort((a, b) => a.order - b.order).map((document) => this.publicDocument(document)),
      annotations: this.annotations.filter((annotation) => annotation.projectId === projectId && annotation.status === "active" && this.isDocumentActive(annotation.documentId)).map((annotation) => this.publicAnnotation(annotation)),
      memory: this.getProjectMemory(projectId)
    };
  }

  createProject(input: { template: Project["manuscriptMode"]; projectTitle: string }): ProjectData {
    const now = new Date().toISOString();
    const project: Project = {
      id: randomUUID(),
      title: input.projectTitle,
      manuscriptMode: input.template,
      structureRevision: 1,
      createdAt: now,
      updatedAt: now
    };
    this.projects.push(project);
    this.storyInfo.push({ projectId: project.id, title: "", description: "", revision: 1, updatedAt: now });
    this.documents.push({
      id: randomUUID(), projectId: project.id, kind: "chapter", title: "", order: 0,
      content: emptyDocumentContent(), revision: 1, updatedAt: now, status: "active"
    });
    this.memoryGenerations.set(project.id, 0);
    return this.getProject(project.id);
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
    const storyInfo = this.storyInfoFor(input.projectId);
    if (storyInfo.revision !== input.expectedRevision) throw new Error("Story info revision conflict");
    storyInfo.title = input.title;
    storyInfo.description = input.description;
    storyInfo.revision += 1;
    storyInfo.updatedAt = new Date().toISOString();
    this.projectFor(input.projectId).updatedAt = storyInfo.updatedAt;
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
    const document = this.documents.find((item) => item.id === id && item.status === "active");
    return document ? this.publicDocument(document) : null;
  }

  saveDocument(id: string, content: DocumentContent, expectedRevision: number): Document {
    const document = this.documents.find((item) => item.id === id && item.status === "active");
    if (!document) {
      throw new Error("Document not found");
    }
    if (document.revision !== expectedRevision) {
      throw new Error(`Document revision conflict: expected ${expectedRevision}, current ${document.revision}`);
    }
    document.content = structuredClone(content);
    document.revision += 1;
    document.updatedAt = new Date().toISOString();
    this.projectFor(document.projectId).updatedAt = document.updatedAt;
    return this.publicDocument(document);
  }

  getDocumentRecovery(documentId: string): DocumentRecovery | null {
    const recovery = this.recoveries.get(documentId);
    return recovery ? structuredClone(recovery) : null;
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

  saveIntent(projectId: string, draft: IntentDraft): AuthorIntent {
    return this.saveAnnotation(projectId, draft, "author-intent") as AuthorIntent;
  }

  saveIntentWithMemory(
    projectId: string,
    draft: IntentDraft,
    candidate: ProjectMemoryCandidate | null
  ): { intent: AuthorIntent; memoryUpdate?: ProjectMemoryUpdate; memory: ProjectMemorySnapshot } {
    this.projectFor(projectId);
    const document = this.documents.find((item) => item.id === draft.anchor.documentId && item.status === "active");
    if (!document || document.projectId !== projectId || document.revision !== draft.anchor.revision) {
      throw new Error("Document changed while Stuck? was open");
    }
    if (candidate && candidate.expectedGeneration !== this.memoryGeneration(projectId)) throw new Error("Project memory changed while Stuck? was open");
    if (candidate && !candidate.topicKey.trim()) throw new Error("Project memory topic must not be empty");
    const intent = this.saveIntent(projectId, draft);
    const memoryUpdate = candidate ? this.commitMemoryCandidate(projectId, candidate) : undefined;
    return { intent, memoryUpdate, memory: this.getProjectMemory(projectId) };
  }

  saveTag(projectId: string, draft: TagDraft): AuthorTag {
    return this.saveAnnotation(projectId, draft, "author-note") as AuthorTag;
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

  getProjectMemory(projectId: string): ProjectMemorySnapshot {
    this.projectFor(projectId);
    return {
      generation: this.memoryGeneration(projectId),
      items: structuredClone(this.memory.filter((item) => item.projectId === projectId && item.status === "active"))
    };
  }

  correctProjectMemory(projectId: string, id: string, statement: string, expectedGeneration: number): ProjectMemorySnapshot {
    const previous = this.activeMemory(projectId, id, expectedGeneration);
    this.commitMemoryCandidate(projectId, {
      topicKey: previous.topicKey,
      kind: previous.kind,
      statement,
      certainty: "confirmed",
      authorQuote: statement,
      sourceSessionId: "manual",
      sourceDocumentId: previous.sourceDocumentId ?? "",
      sourceRevision: previous.sourceRevision ?? 0,
      expectedGeneration
    }, "author-correction");
    return this.getProjectMemory(projectId);
  }

  forgetProjectMemory(projectId: string, id: string, expectedGeneration: number): ProjectMemorySnapshot {
    const item = this.activeMemory(projectId, id, expectedGeneration);
    item.status = "superseded";
    item.updatedAt = new Date().toISOString();
    this.memoryGenerations.set(projectId, expectedGeneration + 1);
    return this.getProjectMemory(projectId);
  }

  clearProjectMemory(projectId: string, expectedGeneration: number): ProjectMemorySnapshot {
    this.checkGeneration(projectId, expectedGeneration);
    const now = new Date().toISOString();
    this.memory.filter((item) => item.projectId === projectId && item.status === "active").forEach((item) => {
      item.status = "superseded";
      item.updatedAt = now;
    });
    this.memoryGenerations.set(projectId, expectedGeneration + 1);
    return this.getProjectMemory(projectId);
  }

  undoProjectMemory(projectId: string, id: string): ProjectMemorySnapshot {
    const item = this.memory.find((entry) => entry.id === id && entry.projectId === projectId);
    if (!item || item.status !== "active") throw new Error("Memory update is no longer active");
    item.status = "superseded";
    item.updatedAt = new Date().toISOString();
    if (item.supersedesId) {
      const previous = this.memory.find((entry) => entry.id === item.supersedesId && entry.projectId === projectId);
      if (previous && previous.supersededBy === item.id) {
        previous.status = "active";
        previous.supersededBy = undefined;
        previous.updatedAt = item.updatedAt;
      }
    }
    this.memoryGenerations.set(projectId, this.memoryGeneration(projectId) + 1);
    return this.getProjectMemory(projectId);
  }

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
    draft: IntentDraft | TagDraft,
    kind: "author-intent" | "author-note"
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

  private activeMemory(projectId: string, id: string, expectedGeneration: number): ProjectMemoryItem {
    this.checkGeneration(projectId, expectedGeneration);
    const item = this.memory.find((entry) => entry.id === id && entry.projectId === projectId && entry.status === "active");
    if (!item) throw new Error("Active project memory not found");
    return item;
  }

  private checkGeneration(projectId: string, expectedGeneration: number): void {
    this.projectFor(projectId);
    if (this.memoryGeneration(projectId) !== expectedGeneration) throw new Error("Project memory generation conflict");
  }

  private commitMemoryCandidate(
    projectId: string,
    candidate: ProjectMemoryCandidate,
    source: ProjectMemoryItem["source"] = "stuck-author"
  ): ProjectMemoryUpdate {
    this.checkGeneration(projectId, candidate.expectedGeneration);
    const topicKey = candidate.topicKey.trim();
    if (!topicKey) throw new Error("Project memory topic must not be empty");
    const previous = this.memory.find((item) => item.projectId === projectId && item.status === "active" && item.topicKey === topicKey);
    const now = new Date().toISOString();
    const generation = candidate.expectedGeneration + 1;
    this.memoryGenerations.set(projectId, generation);
    const item: ProjectMemoryItem = {
      id: randomUUID(),
      projectId,
      topicKey,
      kind: candidate.kind,
      statement: candidate.statement,
      certainty: source === "author-correction" ? "confirmed" : candidate.certainty,
      source,
      sourceQuote: candidate.authorQuote,
      sourceSessionId: source === "stuck-author" ? candidate.sourceSessionId : undefined,
      sourceDocumentId: candidate.sourceDocumentId || undefined,
      sourceRevision: candidate.sourceRevision || undefined,
      status: "active",
      supersedesId: previous?.id,
      lastConfirmedAt: now,
      generation,
      createdAt: now,
      updatedAt: now
    };
    if (previous) {
      previous.status = "superseded";
      previous.supersededBy = item.id;
      previous.updatedAt = now;
    }
    this.memory.push(item);
    return { item: structuredClone(item), previousItemId: previous?.id };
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

  private memoryGeneration(projectId: string): number {
    return this.memoryGenerations.get(projectId) ?? 0;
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
}
