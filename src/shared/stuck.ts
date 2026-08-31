import type { TagDraft } from "../domain/annotation";
import type { ProjectMemorySnapshot } from "../domain/memory";
import type { Annotation } from "../domain/annotation";

export type StuckQuestion = {
  sessionId: string;
  recognition: string;
  question: string;
};

export type StuckDraft = {
  sessionId: string;
  draftId: string;
  recognition: string;
  draft: TagDraft;
};

export type StuckSaveResult = {
  annotation: Annotation;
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
