import type { Annotation } from "./annotation";
import type { Document } from "./document";
import type { MemoryDirectorySnapshot } from "./memoryFiles";
import type { StoryInfo } from "./storyInfo";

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

export type ProjectSummary = {
  id: string;
  projectTitle: string;
  novelTitle: string;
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
