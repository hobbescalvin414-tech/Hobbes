import { citationSchema } from "../shared/library";
import { z } from "zod";
import type { ReviewSource } from "../shared/review";

export type ReviewReportProvenance = {
  invocationId?: string;
  taskVersion?: string;
  promptVersion?: string;
  schemaVersion?: string;
  provider?: string;
  model?: string;
  importedFromJournal?: boolean;
};

export type ReviewReport = {
  id: string;
  projectId: string;
  title: string;
  content: string;
  createdAt: string;
  source: ReviewSource;
  provenance?: ReviewReportProvenance;
};

const revision = z.number().int().nonnegative();
const nonblank = z.string().refine((text) => text.trim().length > 0);
const timestamp = z.string().refine((value) => Number.isFinite(Date.parse(value)));
export const reviewReportSchema = z.object({
  id: nonblank,
  projectId: nonblank,
  title: nonblank,
  content: nonblank,
  createdAt: timestamp,
  source: z.object({
    capturedAt: timestamp,
    citations: z.array(citationSchema).max(12).optional(),
    scope: z.enum(["full", "current", "selected"]),
    structureRevision: revision.optional(),
    storyInfoRevision: revision.optional(),
    memoryGeneration: revision.optional(),
    documents: z.array(z.object({ id: nonblank, title: z.string(), revision }).strict()).optional(),
    contextDocuments: z.array(z.object({ id: nonblank, revision }).strict()).optional()
  }).strict(),
  provenance: z.object({
    invocationId: nonblank.optional(), taskVersion: nonblank.optional(), promptVersion: nonblank.optional(),
    schemaVersion: nonblank.optional(), provider: nonblank.optional(), model: nonblank.optional(),
    importedFromJournal: z.boolean().optional()
  }).strict().optional()
}).strict();
