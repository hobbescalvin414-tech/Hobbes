import { z } from "zod";

const id = z.string().min(1).max(500);
const position = z.int().nonnegative();
const edit = z.object({
  at: position,
  source: z.enum(["input", "composition", "backspace", "delete", "paste", "drop", "cut",
    "undo", "redo", "format", "paragraph", "replace", "whole"]),
  from: position,
  to: position,
  before: z.string(),
  after: z.string()
}).strict();

export const writingBatchSchema = z.object({
  projectId: id,
  documentId: id,
  sessionId: id,
  batchId: id,
  previous: id.optional(),
  checkpoint: z.string().optional(),
  gap: z.boolean().optional(),
  edits: z.array(edit).max(128),
  seal: z.boolean().optional(),
  end: z.boolean().optional()
}).strict();

export type WritingBatch = z.infer<typeof writingBatchSchema>;
export type WritingEdit = z.infer<typeof edit>;
