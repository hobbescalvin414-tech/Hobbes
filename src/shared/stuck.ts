import type { IntentDraft } from "../domain/annotation";

export type StuckQuestion = {
  sessionId: string;
  recognition: string;
  question: string;
  steps: number;
  tools: string[];
};

export type StuckDraft = {
  sessionId: string;
  recognition: string;
  draft: IntentDraft;
  steps: number;
  tools: string[];
};
