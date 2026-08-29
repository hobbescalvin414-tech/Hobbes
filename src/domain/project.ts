import type { Annotation } from "./annotation";
import type { Document } from "./document";

export type Project = {
  id: string;
  title: string;
  createdAt: string;
};

export type ProjectData = {
  project: Project;
  documents: Document[];
  annotations: Annotation[];
};
