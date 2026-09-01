export type LegacyProjectMemoryKind = "intent" | "constraint" | "open-question";
export type LegacyProjectMemoryCertainty = "confirmed" | "likely" | "tentative";
export type LegacyProjectMemoryStatus = "active" | "superseded";
export type LegacyProjectMemorySource = "stuck-author" | "author-correction";

/** Read-only V3 row shape retained solely for the V9 migration. */
export type LegacyProjectMemoryItem = {
  id: string;
  projectId: string;
  topicKey: string;
  kind: LegacyProjectMemoryKind;
  statement: string;
  certainty: LegacyProjectMemoryCertainty;
  source: LegacyProjectMemorySource;
  sourceQuote?: string;
  sourceSessionId?: string;
  sourceDocumentId?: string;
  sourceRevision?: number;
  status: LegacyProjectMemoryStatus;
  supersedesId?: string;
  supersededBy?: string;
  lastConfirmedAt?: string;
  generation: number;
  createdAt: string;
  updatedAt: string;
};
