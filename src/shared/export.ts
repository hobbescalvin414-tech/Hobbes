import { z } from "zod";

export const exportManuscriptSchema = z.object({
  projectId: z.string().min(1).max(500),
  format: z.enum(["docx", "markdown", "text"]),
  documentIds: z.array(z.string().min(1).max(500)).min(1)
    .refine((ids) => new Set(ids).size === ids.length, "章节不能重复").optional(),
  includeTitle: z.boolean().default(false),
  includeStoryInfo: z.boolean().default(false),
  includeAnnotations: z.boolean().default(false)
}).strict();

export type ExportManuscriptInput = z.input<typeof exportManuscriptSchema>;
export type ExportOptions = z.output<typeof exportManuscriptSchema>;
export type ExportResult = { status: "saved"; fileName: string } | { status: "cancelled" };
