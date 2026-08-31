import type { Annotation } from "./annotation";
import type { Document } from "./document";
import type { ProjectMemorySnapshot } from "./memory";
import type { StoryInfo } from "./storyInfo";

export type ManuscriptMode = "single" | "chapters";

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
  memory: ProjectMemorySnapshot;
};

export type ProjectStructureResult = {
  project: Project;
  documents: Document[];
};
