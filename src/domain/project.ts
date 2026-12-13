import type { Annotation } from "./annotation";
import type { Document } from "./document";
import type { MemoryDirectorySnapshot } from "./memoryFiles";
import type { StoryInfo } from "./storyInfo";

export const untitled = "未命名作品";

export type ManuscriptMode = "single" | "chapters";

export type NewProject = {
  template: ManuscriptMode;
  projectTitle: string;
  documents?: Pick<Document, "title" | "content">[];
};

export type Project = {
  id: string;
  title: string;
  manuscriptMode: ManuscriptMode;
  structureRevision: number;
  createdAt: string;
  updatedAt: string;
};

export type TrashedProject = {
  id: string;
  projectTitle: string;
  deletedAt: string;
};

export type ProjectSummary = {
  id: string;
  projectTitle: string;
  manuscriptMode: ManuscriptMode;
  wordCount: number;
  updatedAt: string;
};

export type ProjectData = {
  project: Project;
  storyInfo: StoryInfo;
  documents: Document[];
  annotations: Annotation[];
  memory: MemoryDirectorySnapshot;
};

export type OpenedProject = ProjectData & { recoveryDocumentIds: string[] };

export type ProjectStructureResult = {
  project: Project;
  documents: Document[];
};

export function compareDocuments(left: Document, right: Document): number {
  return left.order - right.order || left.id.localeCompare(right.id);
}

export function orderedDocuments(data: ProjectStructureResult): Document[] {
  return data.documents.filter((item) => item.projectId === data.project.id).sort(compareDocuments);
}
