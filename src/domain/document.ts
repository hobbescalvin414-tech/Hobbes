import type { JsonValue } from "../shared/json";

export type DocumentContent = {
  schemaVersion: 1;
  value: JsonValue;
};

export type Document = {
  id: string;
  projectId: string;
  kind: "chapter";
  title: string;
  order: number;
  content: DocumentContent;
  revision: number;
  updatedAt: string;
};

export type DocumentRecovery = {
  documentId: string;
  baseRevision: number;
  content: DocumentContent;
  updatedAt: string;
};

export type TrashedDocument = Document & {
  deletedAt: string;
};

export type SaveDocumentResult =
  | { status: "saved"; document: Document }
  | { status: "recovered"; document: Document; recovery: DocumentRecovery };

export const emptyDocumentContent = (): DocumentContent => ({
  schemaVersion: 1,
  value: {
    type: "doc",
    content: [{ type: "paragraph" }]
  }
});

export { getDocumentText } from "./manuscript";
