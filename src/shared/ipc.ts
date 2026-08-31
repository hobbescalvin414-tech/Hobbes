import { z } from "zod";
import type { Annotation, AuthorTag, TrashedAnnotation } from "../domain/annotation";
import type { ProjectMemorySnapshot } from "../domain/memory";
import type { Document, DocumentContent, DocumentRecovery, SaveDocumentResult, TrashedDocument } from "../domain/document";
import type { EditorPreferences } from "../domain/preferences";
import type { ProjectData, ProjectStructureResult, ProjectSummary } from "../domain/project";
import type { StoryInfo } from "../domain/storyInfo";
import type { StuckActivityMessage, StuckDraft, StuckQuestion, StuckSaveResult } from "./stuck";
import type { JsonValue } from "./json";
export { channels } from "./channels";

export const jsonSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(jsonSchema), z.record(z.string(), jsonSchema)])
);

export const documentContentSchema: z.ZodType<DocumentContent> = z.object({
  schemaVersion: z.literal(1),
  value: jsonSchema
}).strict();

const idSchema = z.string().min(1).max(200);
const projectTitleSchema = z.string().max(200);
const novelTitleSchema = z.string().max(200);
const chapterTitleSchema = z.string().max(200);

export const saveDocumentSchema = z.object({
  id: idSchema,
  content: documentContentSchema,
  baseContent: documentContentSchema.optional(),
  expectedRevision: z.number().int().positive()
}).strict();

export const openProjectSchema = z.object({ projectId: idSchema }).strict();
export const createProjectSchema = z.object({
  template: z.enum(["single", "chapters"]),
  projectTitle: projectTitleSchema.optional()
}).strict();
export const createDocumentSchema = z.object({
  projectId: idSchema,
  afterDocumentId: idSchema,
  expectedStructureRevision: z.number().int().positive()
}).strict();
export const renameDocumentSchema = z.object({
  projectId: idSchema,
  documentId: idSchema,
  title: chapterTitleSchema,
  expectedStructureRevision: z.number().int().positive()
}).strict();
export const listTrashedDocumentsSchema = z.object({ projectId: idSchema }).strict();
export const moveDocumentToTrashSchema = z.object({
  projectId: idSchema,
  documentId: idSchema,
  expectedStructureRevision: z.number().int().positive()
}).strict();
export const restoreDocumentSchema = moveDocumentToTrashSchema;
export const updateStoryInfoSchema = z.object({
  projectId: idSchema,
  title: novelTitleSchema,
  description: z.string().max(20_000),
  expectedRevision: z.number().int().positive()
}).strict();
export const editorPreferencesSchema = z.object({
  font: z.enum(["serif", "system"]),
  fontSize: z.enum(["small", "standard", "large"]),
  lineHeight: z.enum(["compact", "comfortable", "loose"]),
  width: z.enum(["narrow", "standard", "wide"])
}).strict();
export const getDocumentRecoverySchema = z.object({ projectId: idSchema, documentId: idSchema }).strict();
export const resolveDocumentRecoverySchema = z.object({
  projectId: idSchema,
  documentId: idSchema,
  action: z.enum(["use-recovery", "discard-recovery"]),
  expectedRevision: z.number().int().positive()
}).strict();

const selectionSchema = z
  .object({
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
    quote: z.string().max(10_000).refine((value) => value.trim().length > 0, { message: "Selection must not be empty" })
  }).strict()
  .refine((value) => value.to > value.from, { message: "Selection must not be empty" });

export const addTagSchema = z.object({
  documentId: idSchema,
  text: z.string().trim().min(1).max(2_000),
  selection: selectionSchema
}).strict();

export const deleteTagSchema = z.object({
  projectId: idSchema,
  id: z.string().min(1)
}).strict();
export const listTrashedTagsSchema = z.object({ projectId: idSchema }).strict();
export const restoreTagSchema = z.object({ projectId: idSchema, id: idSchema }).strict();

export const startStuckSchema = z
  .object({
    documentId: z.string().min(1),
    requestId: z.string().min(1),
    sessionId: z.string().min(1),
    difficulty: z.string().trim().min(1).max(2_000),
    ...selectionSchema.shape
  }).strict()
  .refine((value) => value.to > value.from, { message: "Selection must not be empty" });

export const replyStuckSchema = z.object({
  sessionId: z.string().min(1),
  requestId: z.string().min(1),
  text: z.string().trim().min(1).max(2_000)
}).strict();

export const cancelStuckSchema = z.object({
  requestId: z.string().min(1)
}).strict();

export const stuckActivitySchema = z.object({
  phase: z.enum(["question", "note"]),
  status: z.enum([
    "preparing", "reading-selection", "reading-chapter", "reading-manuscript",
    "searching-manuscript", "reading-annotations", "reading-memory",
    "organizing-context", "thinking", "preparing-result", "still-working"
  ]),
  label: z.string().min(1).max(80)
}).strict();

export const stuckActivityMessageSchema = z.object({
  requestId: z.string().min(1),
  activity: stuckActivitySchema.nullable()
}).strict();

export const sessionSchema = z.object({
  sessionId: z.string().min(1)
}).strict();

export const saveStuckSchema = sessionSchema.extend({
  draftId: z.string().min(1)
});

const memoryMutationSchema = z.object({
  projectId: z.string().min(1),
  id: z.string().min(1),
  expectedGeneration: z.number().int().nonnegative()
}).strict();

export const correctMemorySchema = memoryMutationSchema.extend({
  statement: z.string().trim().min(1).max(500)
});

export const forgetMemorySchema = memoryMutationSchema;

export const clearMemorySchema = z.object({
  projectId: z.string().min(1),
  expectedGeneration: z.number().int().nonnegative()
}).strict();

export const undoMemorySchema = z.object({
  projectId: z.string().min(1),
  id: z.string().min(1)
}).strict();

export interface HobbesApi {
  listProjects(): Promise<ProjectSummary[]>;
  lastOpenedProject(): Promise<string | null>;
  openProject(input: z.input<typeof openProjectSchema>): Promise<ProjectData>;
  createProject(input: z.input<typeof createProjectSchema>): Promise<ProjectData>;
  saveDocument(input: z.input<typeof saveDocumentSchema>): Promise<SaveDocumentResult>;
  getDocumentRecovery(input: z.input<typeof getDocumentRecoverySchema>): Promise<DocumentRecovery | null>;
  resolveDocumentRecovery(input: z.input<typeof resolveDocumentRecoverySchema>): Promise<Document>;
  createDocument(input: z.input<typeof createDocumentSchema>): Promise<ProjectStructureResult>;
  renameDocument(input: z.input<typeof renameDocumentSchema>): Promise<ProjectStructureResult>;
  listTrashedDocuments(input: z.input<typeof listTrashedDocumentsSchema>): Promise<TrashedDocument[]>;
  moveDocumentToTrash(input: z.input<typeof moveDocumentToTrashSchema>): Promise<ProjectStructureResult>;
  restoreDocument(input: z.input<typeof restoreDocumentSchema>): Promise<ProjectStructureResult>;
  updateStoryInfo(input: z.input<typeof updateStoryInfoSchema>): Promise<StoryInfo>;
  getEditorPreferences(): Promise<EditorPreferences>;
  updateEditorPreferences(input: z.input<typeof editorPreferencesSchema>): Promise<EditorPreferences>;
  onCloseRequested(callback: () => void): () => void;
  closeReady(): Promise<void>;
  addTag(input: z.input<typeof addTagSchema>): Promise<AuthorTag>;
  deleteTag(input: z.input<typeof deleteTagSchema>): Promise<void>;
  listTrashedTags(input: z.input<typeof listTrashedTagsSchema>): Promise<TrashedAnnotation[]>;
  restoreTag(input: z.input<typeof restoreTagSchema>): Promise<Annotation>;
  startStuck(input: z.input<typeof startStuckSchema>): Promise<StuckQuestion>;
  replyStuck(input: z.input<typeof replyStuckSchema>): Promise<StuckDraft>;
  cancelStuck(input: z.input<typeof cancelStuckSchema>): Promise<void>;
  saveStuck(input: z.input<typeof saveStuckSchema>): Promise<StuckSaveResult>;
  discardStuck(input: z.input<typeof sessionSchema>): Promise<void>;
  onStuckActivity(callback: (message: StuckActivityMessage) => void): () => void;
  correctMemory(input: z.input<typeof correctMemorySchema>): Promise<ProjectMemorySnapshot>;
  forgetMemory(input: z.input<typeof forgetMemorySchema>): Promise<ProjectMemorySnapshot>;
  clearMemory(input: z.input<typeof clearMemorySchema>): Promise<ProjectMemorySnapshot>;
  undoMemory(input: z.input<typeof undoMemorySchema>): Promise<ProjectMemorySnapshot>;
}
