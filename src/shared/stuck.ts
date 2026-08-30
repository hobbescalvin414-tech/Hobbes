import type { TagDraft } from "../domain/annotation";
import type { ProjectMemoryCandidate, ProjectMemorySnapshot, ProjectMemoryUpdate } from "../domain/memory";
import type { Annotation } from "../domain/annotation";

export type StuckTrace = {
  steps: number;
  tools: string[];
  provenance: {
    invocationId: string;
    provider: string;
    model: string;
    taskVersion: number;
    promptVersion: string;
    schemaVersion: string;
    finishReason: string;
    inputRevision?: number;
  };
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    providerRequests: number;
    loopCalls: number;
  };
};

export type StuckQuestion = StuckTrace & {
  sessionId: string;
  recognition: string;
  question: string;
};

export type StuckDraft = StuckTrace & {
  sessionId: string;
  draftId: string;
  recognition: string;
  draft: TagDraft;
  memoryCandidate: ProjectMemoryCandidate | null;
};

export type StuckSaveResult = {
  annotation: Annotation;
  memoryUpdate?: ProjectMemoryUpdate;
  memory: ProjectMemorySnapshot;
};

export type StuckActivity = {
  phase: "question" | "note";
  status:
    | "preparing"
    | "reading-selection"
    | "reading-chapter"
    | "reading-manuscript"
    | "searching-manuscript"
    | "reading-annotations"
    | "reading-memory"
    | "organizing-context"
    | "thinking"
    | "preparing-result"
    | "still-working";
  label: string;
};

export type StuckActivityMessage = {
  requestId: string;
  activity: StuckActivity | null;
};
