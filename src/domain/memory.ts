export type ProjectMemoryKind = "intent" | "constraint" | "open-question";
export type ProjectMemoryCertainty = "confirmed" | "likely" | "tentative";
export type ProjectMemoryStatus = "active" | "superseded";
export type ProjectMemorySource = "stuck-author" | "author-correction";

export type ProjectMemoryItem = {
  id: string;
  projectId: string;
  topicKey: string;
  kind: ProjectMemoryKind;
  statement: string;
  certainty: ProjectMemoryCertainty;
  source: ProjectMemorySource;
  sourceQuote?: string;
  sourceSessionId?: string;
  sourceDocumentId?: string;
  sourceRevision?: number;
  status: ProjectMemoryStatus;
  supersedesId?: string;
  supersededBy?: string;
  lastConfirmedAt?: string;
  generation: number;
  createdAt: string;
  updatedAt: string;
};

export type ProjectMemoryCandidate = {
  topicKey: string;
  kind: ProjectMemoryKind;
  statement: string;
  certainty: ProjectMemoryCertainty;
  authorQuote: string;
  sourceSessionId: string;
  sourceDocumentId: string;
  sourceRevision: number;
  expectedGeneration: number;
};

export type ProjectMemorySnapshot = {
  generation: number;
  items: ProjectMemoryItem[];
};

export type ProjectMemoryUpdate = {
  item: ProjectMemoryItem;
  previousItemId?: string;
};
