import type { Citation, Passage } from "./library";
import type { HobbesPose } from "./hobbes";
export type ReviewScope = "full" | "current" | "selected";

export type ReviewStartInput = {
  projectId: string;
  scope: ReviewScope;
  documentIds?: string[];
  focus?: string;
  passages?: Passage[];
  sessionId?: string;
  revision?: { reportId: string; feedback: string };
};

export type ReviewSource = {
    capturedAt: string;
    citations?: Citation[];
    scope: ReviewScope;
    structureRevision?: number;
    storyInfoRevision?: number;
    memoryGeneration?: number;
    documents?: { id: string; title: string; revision: number }[];
    contextDocuments?: { id: string; revision: number }[];
};

export type ReviewResult = {
  sessionId: string;
  title: string;
  content: string;
  createdAt: string;
  source: ReviewSource;
  saved: boolean;
};

export type ReviewActivityMessage = {
  requestId: string;
  label: string | null;
  pose?: HobbesPose | null;
};
