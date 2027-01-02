import type { ChatProgress, ChatCommand, ChatPage } from "./chat";
import type { LibraryAction, LibraryResponse } from "./library";
import type { WritingBatch } from "./writing";
import { z } from "zod";
import type { ModelSettingsApi } from "./modelSettings";
import type { Annotation, AuthorTag, TrashedAnnotation } from "../domain/annotation";
import type { MemoryDirectorySnapshot } from "../domain/memoryFiles";
import type { Document, DocumentContent, SaveDocumentResult, TrashedDocument } from "../domain/document";
import type { EditorPreferences } from "../domain/preferences";
import type { OpenedProject, ProjectData, ProjectStructureResult, ProjectSummary, TrashedProject } from "../domain/project";
import type { StoryInfo } from "../domain/storyInfo";
import type { StuckActivityMessage, StuckDraft, StuckQuestion, StuckSaveResult } from "./stuck";
import type { JsonValue } from "./json";
import type { CruiseDisclosure, CruiseSettings, CruiseStatusView } from "../domain/cruise";
import type { DeveloperLogEvent, DeveloperLogSnapshot } from "../domain/developerLog";
import type { CharacterRequest, CharacterResult } from "../domain/characterReport";
import type { ReviewReport } from "../domain/reviewReport";
import type { ReviewStartInput, ReviewResult, ReviewActivityMessage } from "./review";
import type { ExportManuscriptInput, ExportResult } from "./export";
import { graphKinds, type GraphKind, type StoryData, type StoryTaskInput } from "./story";
export { channels } from "./channels";

export const jsonSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(jsonSchema), z.record(z.string(), jsonSchema)])
);

export const documentContentSchema: z.ZodType<DocumentContent> = z.object({
  schemaVersion: z.literal(1),
  value: jsonSchema
}).strict();

const idSchema = z.string().min(1).max(500);
const projectTitleSchema = z.string().max(1_000);
const chapterTitleSchema = z.string().max(1_000);

export const saveDocumentSchema = z.object({
  id: idSchema,
  content: documentContentSchema,
  baseContent: documentContentSchema.optional(),
  expectedRevision: z.number().int().positive()
}).strict();

export const openProjectSchema = z.object({ projectId: idSchema }).strict();
export const renameProjectSchema = openProjectSchema.extend({ title: projectTitleSchema.trim().min(1) });
export type ImportPreview = {
  id: string;
  title: string;
  excerpt: string;
  words: number;
  chapters: { title: string; words: number }[];
};

export const createProjectSchema = z.object({
  importId: idSchema.optional(),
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
  title: projectTitleSchema.trim(),
  description: z.string().max(200_000),
  expectedRevision: z.number().int().positive()
}).strict();
export const editorPreferencesSchema = z.object({
  font: z.enum(["serif", "system"]),
  fontSize: z.enum(["small", "standard", "large"]),
  lineHeight: z.enum(["compact", "comfortable", "loose"]),
  width: z.enum(["narrow", "standard", "wide"])
}).strict();
export const closeReadySchema = z.object({ quit: z.boolean().optional() }).strict().optional();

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
    quote: z.string().max(100_000).refine((value) => value.trim().length > 0, { message: "Selection must not be empty" })
  }).strict()
  .refine((value) => value.to > value.from, { message: "Selection must not be empty" });

export const addTagSchema = z.object({
  documentId: idSchema,
  text: z.string().trim().min(1).max(20_000),
  selection: selectionSchema
}).strict();

export const updateTagSchema = z.object({ projectId: idSchema, id: idSchema, text: addTagSchema.shape.text }).strict();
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
    difficulty: z.string().trim().min(1).max(20_000),
    ...selectionSchema.shape
  }).strict()
  .refine((value) => value.to > value.from, { message: "Selection must not be empty" });

export const replyStuckSchema = z.object({
  sessionId: z.string().min(1),
  requestId: z.string().min(1),
  text: z.string().trim().min(1).max(20_000)
}).strict();

export const cancelStuckSchema = z.object({
  requestId: z.string().min(1)
}).strict();

export const stuckActivitySchema = z.object({
  phase: z.enum(["question", "note"]),
  status: z.enum([
    "preparing", "reading-selection", "reading-chapter", "reading-manuscript",
    "searching-manuscript", "reading-annotations", "reading-memory", "maintaining-memory",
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

export const profileSchema = z.discriminatedUnion("action", [
  z.strictObject({ projectId: idSchema, action: z.literal("correct"), text: z.string().trim().min(1).max(400) }),
  z.strictObject({ projectId: idSchema, action: z.enum(["clear","inspect"]) })
]);
export const clearMemorySchema = z.object({
  projectId: z.string().min(1),
  expectedGeneration: z.number().int().positive(),
  expectedFiles: z.array(z.object({
    path: z.string().min(1).max(240),
    revision: z.number().int().positive()
  }).strict()).max(256)
}).strict();
export const getMemorySchema = z.object({ projectId: idSchema }).strict();
export const storyDataSchema = z.strictObject({ projectId: idSchema, section: z.enum(["tools", ...graphKinds, "reader"]) });
export const graphMaintenanceSchema = z.strictObject({ projectId: idSchema, kind: z.enum(graphKinds), enabled: z.boolean() });
export const storyRequestSchema = z.strictObject({ requestId: idSchema });
export const storyTaskSchema = storyRequestSchema.extend({
  projectId: idSchema,
  input: z.union([
    z.strictObject({ target: z.literal("reader"), mode: z.enum(["continue", "restart"]) }),
    z.strictObject({ target: z.literal("memory"), mode: z.literal("check"), guidance: z.string().optional() }),
    z.strictObject({ target: z.enum(graphKinds), mode: z.enum(["check", "rebuild"]), guidance: z.string().optional() })
  ])
});
export const getCruiseSchema = z.object({ projectId: idSchema }).strict();
export const updateCruiseSettingsSchema = z.object({
  projectId: idSchema,
  mode: z.enum(["off", "quiet"]),
  confirmed: z.boolean().optional(),
  expectedModelRevision: z.number().int().nonnegative().optional(),
  intervalMinutes: z.number().int().positive().optional()
}).strict();
export const cruiseStatusSchema = z.object({
  projectId: idSchema,
  mode: z.enum(["off", "quiet"]),
  lastStatus: z.enum(["disabled", "idle", "waiting", "running", "preempting", "succeeded", "no-change", "cancelled", "failed", "deferred"]),
  lastStartedAt: z.string().optional(), lastCompletedAt: z.string().optional(), nextEligibleAt: z.string().optional(),
  sessionRunCount: z.number().int().nonnegative(),
  activity: z.enum(["sleeping", "reading", "remembering", "maintaining-memory", "thinking", "preempting", "resuming"]),
  label: z.string().min(1).max(80)
}).strict();
const logSource = z.enum(["runtime","scheduler","reasoning","activity","retrieval"]);
export const getDeveloperLogSchema = z.object({
  projectId: idSchema.optional(), source: logSource.optional(), issues: z.boolean().optional(),
  search: z.string().max(200).optional(), invocationId: idSchema.optional(), before: z.int().positive().optional()
}).strict();
export const developerLogEventSchema: z.ZodType<DeveloperLogEvent> = z.object({
  id: idSchema,
  occurredAt: z.string().min(1),
  source: logSource,
  kind: z.string().min(1),
  summary: z.string().min(1),
  projectId: idSchema.optional(),
  invocationId: idSchema.optional(),
  requestId: idSchema.optional(),
  level: z.enum(["info", "warning", "error"]),
  detail: jsonSchema.optional()
}).strict();
export const developerLogSnapshotSchema: z.ZodType<DeveloperLogSnapshot> = z.object({
  available: z.boolean(),
  persistent: z.boolean().optional(), development: z.boolean().optional(), next: z.int().positive().optional(),
  events: z.array(developerLogEventSchema)
}).strict();

export type WritingHeat = { day: string; level: number };

export interface HobbesApi extends ModelSettingsApi {
  chat(projectId:string,input:ChatCommand):Promise<ChatPage>;
  onChat(listener:(event:ChatProgress)=>void):()=>void;
  library<T extends LibraryAction>(projectId: string, input: T): Promise<LibraryResponse[T["action"]]>;
  onLibraryProgress(callback: (projectId: string, percent: number) => void): () => void;
  getStoryData(projectId: string, section: StoryData["section"]): Promise<StoryData>;
  setGraphMaintenance(projectId: string, kind: GraphKind, enabled: boolean): Promise<void>;
  runStoryTask(projectId: string, requestId: string, input: StoryTaskInput): Promise<void>;
  cancelStoryTask(requestId: string): Promise<void>;
  exportManuscript(input: ExportManuscriptInput): Promise<ExportResult>;
  revealExport(): Promise<void>;
  startCharacter(input: CharacterRequest & { requestId: string }): Promise<CharacterResult>;
  cancelCharacter(input: { requestId: string }): Promise<void>;
  characterHistory(input: { projectId: string }): Promise<CharacterResult[]>;
  saveCharacter(input: { projectId: string; id: string }): Promise<CharacterResult>;
  listReviewReports(input: { projectId: string }): Promise<ReviewReport[]>;
  saveReviewReport(input: { projectId: string; sessionId: string }): Promise<ReviewResult>;
  deleteReviewReport(input: { projectId: string; id: string }): Promise<boolean>;
  startReview(input: ReviewStartInput & { requestId: string }): Promise<ReviewResult>;
  cancelReview(input: { requestId: string }): Promise<void>;
  onReviewActivity(callback: (message: ReviewActivityMessage) => void): () => void;
  listProjects(): Promise<ProjectSummary[]>;
  renameProject(input: z.input<typeof renameProjectSchema>): Promise<void>;
  listTrashedProjects(): Promise<TrashedProject[]>;
  trashProject(input: { projectId: string }): Promise<void>;
  restoreProject(input: { projectId: string }): Promise<void>;
  deleteProject(input: { projectId: string }): Promise<void>;
  writingActivity(): Promise<WritingHeat[]>;
  lastOpenedProject(): Promise<string | null>;
  openProject(input: z.input<typeof openProjectSchema>): Promise<OpenedProject>;
  previewImport(): Promise<ImportPreview | null>;
  cancelImport(): Promise<void>;
  createProject(input: z.input<typeof createProjectSchema>): Promise<ProjectData>;
  saveDocument(input: z.input<typeof saveDocumentSchema>): Promise<SaveDocumentResult>;
  recordWriting(input: WritingBatch): Promise<boolean>;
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
  closeReady(input?: { quit?: boolean }): Promise<void>;
  toggleFullScreen(): Promise<void>;
  selectionMenu(): Promise<"note" | "strike" | "center" | null>;
  addTag(input: z.input<typeof addTagSchema>): Promise<AuthorTag>;
  updateTag(input: z.input<typeof updateTagSchema>): Promise<Annotation>;
  deleteTag(input: z.input<typeof deleteTagSchema>): Promise<void>;
  listTrashedTags(input: z.input<typeof listTrashedTagsSchema>): Promise<TrashedAnnotation[]>;
  restoreTag(input: z.input<typeof restoreTagSchema>): Promise<Annotation>;
  startStuck(input: z.input<typeof startStuckSchema>): Promise<StuckQuestion>;
  replyStuck(input: z.input<typeof replyStuckSchema>): Promise<StuckDraft>;
  cancelStuck(input: z.input<typeof cancelStuckSchema>): Promise<void>;
  saveStuck(input: z.input<typeof saveStuckSchema>): Promise<StuckSaveResult>;
  discardStuck(input: z.input<typeof sessionSchema>): Promise<void>;
  onStuckActivity(callback: (message: StuckActivityMessage) => void): () => void;
  getMemory(input: z.input<typeof getMemorySchema>): Promise<MemoryDirectorySnapshot>;
  authorProfile?(input: z.input<typeof profileSchema>): Promise<unknown>;
  clearMemory(input: z.input<typeof clearMemorySchema>): Promise<MemoryDirectorySnapshot>;
  getCruiseSettings(input: z.input<typeof getCruiseSchema>): Promise<{ settings: CruiseSettings; disclosure: CruiseDisclosure }>;
  updateCruiseSettings(input: z.input<typeof updateCruiseSettingsSchema>): Promise<CruiseSettings>;
  getCruiseStatus(input: z.input<typeof getCruiseSchema>): Promise<CruiseStatusView>;
  cancelCruise(input: z.input<typeof getCruiseSchema>): Promise<void>;
  onCruiseStatus(callback: (status: CruiseStatusView) => void): () => void;
  exportDeveloperLog(input: z.input<typeof getDeveloperLogSchema>): Promise<number | null>;
  getDeveloperLog(input: z.input<typeof getDeveloperLogSchema>): Promise<DeveloperLogSnapshot>;
  onDeveloperLog(callback: (event: DeveloperLogEvent) => void): () => void;
}
