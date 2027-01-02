import { libraryVersions, passageSchema } from "../shared/library";
import { z } from "zod";
import { reviewReportSchema } from "../domain/reviewReport";
import { PROJECT_CONTEXT_CONTRIBUTOR_IDS } from "./projectContext";
import { manuscriptReadingInstructions } from "./manuscriptInstructions";
import { memoryInstructions, memoryToolGrants } from "./memoryInstructions";
import { storyInstructions, storyReadGrants } from "./storyContext";
import { defineSchema } from "./schema";
import type { ContextContributor, TaskProfile, ToolGrant } from "./types";

const reviewInputSchema = defineSchema("2", z.object({
  scope: z.enum(["full", "current", "selected"]),
  documents: z.array(z.object({ id: z.string().min(1), title: z.string(), revision: z.number().int().nonnegative() }).strict()).min(1),
  focus: z.string(),
  passages: z.array(passageSchema).max(12).optional(),
  revision: z.object({
    feedback: z.string().trim().min(1),
    report: reviewReportSchema.pick({ title: true, content: true, source: true })
  }).strict().optional()
}).strict());

const reviewResultSchema = defineSchema("2", z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1)
}).strict());

export type ReviewTaskInput = ReturnType<typeof reviewInputSchema.parse>;
export type ReviewTaskResult = { title: string; content: string };

export const REVIEW_CONTEXT_ID = "ReviewRequestContext";

export const reviewContextContributor: ContextContributor = {
  id: REVIEW_CONTEXT_ID,
  version: "2",
  activity: { key: "author-input.current" },
  async contribute(input) {
    const { revision, passages, ...request } = reviewInputSchema.parse(input);
    return [
      { kind: "review-request", authority: "current-author", content: { ...request, ...(revision ? { feedback: revision.feedback } : {}) } },
      ...(passages?.length ? [{ kind: "selected-literature", authority: "library" as const, content: passages, sourceVersions: libraryVersions(passages) }] : []),
      ...(revision ? [{ kind: "previous-review", authority: "ai-inference" as const, content: revision.report }] : [])
    ];
  }
};

function readGrant(toolName: string, access: ToolGrant["access"][number]): ToolGrant {
  return { toolName, access: [access], allowedEffects: ["none"] };
}

export const reviewTask: TaskProfile<ReviewTaskInput, ReviewTaskResult> = {
  id: "sharp-review",
  version: "4",
  input: reviewInputSchema,
  objective: "你是 Hobbes。认真审阅作者选定的作品，找出最值得重新考虑的问题。",
  instructions: [
    manuscriptReadingInstructions,
    memoryInstructions,
    storyInstructions,
    { id: "review-scope", text: "围绕作者的关注点和选定章节评论。可读其他章节了解前后文。结合关键原文及所在章节、段落，说清问题如何影响阅读。" },
    { id: "review-revision", text: "有修订意见时，对照旧评稿和最新正文回应作者。可以保留原判断，也可以整体重写。提交有标题的完整修订稿。" },
    { id: "review-writing", text: "标题简短具体，正文直接、公允，不打分，不代写。可以从一个动作谈起，展开判断和依据，给作者留下选择。这不是必填模板。" }
  ],
  context: {
    contributors: [REVIEW_CONTEXT_ID, PROJECT_CONTEXT_CONTRIBUTOR_IDS.storyInfo],
    availableSources: ["manuscript", "story-info", "author-annotations", "project-memory", "graph", "reader-notes"]
  },
  tools: [
    ...["get_manuscript_stats", "get_chapter_stats", "read_full_manuscript", "read_chapter", "read_manuscript_range", "search_manuscript"].map((name) => readGrant(name, "manuscript:read")),
    readGrant("read_annotations", "author-annotations:read"),
    readGrant("read_story_info", "story-info:read"),
    ...storyReadGrants,
    ...memoryToolGrants()
  ],
  primaryTerminal: {
    name: "present_review",
    description: "提交标题和完整评论，保存到项目评稿历史。",
    input: reviewResultSchema
  },
  providerRequirements: ["native-tools", "required-tool-choice"],
  activityMappingKey: "sharp-review",
  turns: { maxToolTurns: 64, maxTerminalAttempts: 8, proseResponse: "finalize" }
};
