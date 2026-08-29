import type { IntentDraft } from "../domain/annotation";
import type { ProjectMemoryCandidate, ProjectMemorySnapshot, ProjectMemoryUpdate } from "../domain/memory";
import type { AuthorIntent } from "../domain/annotation";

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
  draft: IntentDraft;
  memoryCandidate: ProjectMemoryCandidate | null;
};

export type StuckSaveResult = {
  intent: AuthorIntent;
  memoryUpdate?: ProjectMemoryUpdate;
  memory: ProjectMemorySnapshot;
};
