import { z } from "zod";
import type { AuthorIntent, AuthorTag } from "../domain/annotation";
import type { Document, DocumentContent } from "../domain/document";
import type { ProjectData } from "../domain/project";
import type { StuckDraft, StuckQuestion } from "./stuck";
import type { JsonValue } from "./json";
export { channels } from "./channels";

export const jsonSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(jsonSchema), z.record(z.string(), jsonSchema)])
);

export const documentContentSchema: z.ZodType<DocumentContent> = z.object({
  schemaVersion: z.literal(1),
  value: jsonSchema
});

export const saveDocumentSchema = z.object({
  id: z.string().min(1),
  content: documentContentSchema,
  expectedRevision: z.number().int().positive()
});

const selectionSchema = z
  .object({
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
    quote: z.string().trim().min(1).max(10_000)
  })
  .refine((value) => value.to > value.from, { message: "Selection must not be empty" });

export const addTagSchema = z.object({
  documentId: z.string().min(1),
  text: z.string().trim().min(1).max(2_000),
  selection: selectionSchema
});

export const deleteTagSchema = z.object({
  id: z.string().min(1)
});

export const startStuckSchema = z
  .object({
    documentId: z.string().min(1),
    requestId: z.string().min(1),
    sessionId: z.string().min(1),
    difficulty: z.string().trim().min(1).max(2_000),
    ...selectionSchema.shape
  })
  .refine((value) => value.to > value.from, { message: "Selection must not be empty" });

export const replyStuckSchema = z.object({
  sessionId: z.string().min(1),
  requestId: z.string().min(1),
  text: z.string().trim().min(1).max(2_000)
});

export const cancelStuckSchema = z.object({
  requestId: z.string().min(1)
});

export const sessionSchema = z.object({
  sessionId: z.string().min(1)
});

export const saveStuckSchema = sessionSchema.extend({
  draftId: z.string().min(1)
});

export interface HobbesApi {
  openProject(): Promise<ProjectData>;
  saveDocument(input: z.input<typeof saveDocumentSchema>): Promise<Document>;
  onCloseRequested(callback: () => void): () => void;
  closeReady(): Promise<void>;
  addTag(input: z.input<typeof addTagSchema>): Promise<AuthorTag>;
  deleteTag(input: z.input<typeof deleteTagSchema>): Promise<void>;
  startStuck(input: z.input<typeof startStuckSchema>): Promise<StuckQuestion>;
  replyStuck(input: z.input<typeof replyStuckSchema>): Promise<StuckDraft>;
  cancelStuck(input: z.input<typeof cancelStuckSchema>): Promise<void>;
  saveStuck(input: z.input<typeof saveStuckSchema>): Promise<AuthorIntent>;
  discardStuck(input: z.input<typeof sessionSchema>): Promise<void>;
}
