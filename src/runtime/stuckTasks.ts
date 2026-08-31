import { z } from "zod";
import { PROJECT_CONTEXT_CONTRIBUTOR_IDS } from "./projectContext";
import { defineSchema } from "./schema";
import type { ContextContributor, TaskProfile, ToolGrant } from "./types";

const anchorSchema = z.object({
  documentId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  quote: z.string().min(1)
}).strict();

const questionInputSchema = defineSchema("1", z.object({
  difficulty: z.string().min(1).max(4_000),
  selectedText: z.string().min(1).max(1_000_000),
  nearbyText: z.string().max(1_000_000),
  anchor: anchorSchema
}).strict());

const noteInputSchema = defineSchema("1", z.object({
  difficulty: z.string().min(1).max(4_000),
  selectedText: z.string().min(1).max(1_000_000),
  nearbyText: z.string().max(1_000_000),
  recognition: z.string().min(1).max(1_200),
  question: z.string().min(1).max(1_200),
  authorAnswer: z.string().min(1).max(4_000),
  anchor: anchorSchema
}).strict());

const questionResultSchema = defineSchema("1", z.object({
  recognition: z.string().trim().min(1).max(1_200),
  question: z.string().trim().min(1).max(1_200)
}).strict());

const noteResultSchema = defineSchema("1", z.object({
  note: z.string().trim().min(1).max(1_200)
}).strict());

export type StuckQuestionTaskInput = {
  difficulty: string;
  selectedText: string;
  nearbyText: string;
  anchor: z.infer<typeof anchorSchema>;
};

export type StuckNoteTaskInput = StuckQuestionTaskInput & {
  recognition: string;
  question: string;
  authorAnswer: string;
};

export type StuckQuestionResult = { recognition: string; question: string };
export type StuckNoteResult = { note: string };

export const STUCK_SESSION_CONTEXT_ID = "StuckProductSessionContext";

export const stuckSessionContextContributor: ContextContributor = {
  id: STUCK_SESSION_CONTEXT_ID,
  version: "1",
  activity: { key: "stuck.session-context" },
  async contribute(input) {
    if (!input || typeof input !== "object") return [];
    const value = input as Record<string, unknown>;
    if (typeof value.recognition !== "string" || typeof value.question !== "string") return [];
    return [{
      kind: "stuck-product-session",
      authority: "ai-inference",
      content: {
        recognition: value.recognition,
        question: value.question
      }
    }];
  }
};

const questionReadGrants: readonly ToolGrant[] = [
  grant("get_manuscript_stats", "manuscript:read"),
  grant("read_full_manuscript", "manuscript:read"),
  grant("read_chapter", "manuscript:read"),
  grant("read_manuscript_range", "manuscript:read"),
  grant("read_annotations", "author-annotations:read"),
  grant("read_story_info", "story-info:read")
];

const commonContributors = [
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.authorInput,
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.storyInfo,
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations,
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus,
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby,
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.memory
] as const;

export const stuckQuestionTask: TaskProfile<StuckQuestionTaskInput, StuckQuestionResult> = {
  id: "stuck-question",
  version: "2",
  input: questionInputSchema,
  objective: "你是作者的写作伙伴。请针对当前选中的正文提供具体、清晰、容易回应的反馈，帮助作者获得灵感并重新回到写作。",
  instructions: [
    { id: "grounding", text: "反馈必须贴近正文中明确可见的人物、动作、情绪、意象或叙事效果。当前作者输入权威最高；已保存的故事信息和作者批注高于正文效果，项目记忆只是可修订假设。如果故事信息与正文效果不一致，指出差异，不要自行改写任何一方。使用平实直接的语言，不要编造事实或提前泄露作者尚未揭示的信息。" },
    { id: "question", text: "只提出一个重要、开放且容易回答的问题。不要空泛鼓励、泛泛表扬、制造虚假的二选一、把建议伪装成问题，也不要改写正文。" },
    { id: "scope", text: "先使用当前选区、附近正文、预载的作者批注和项目记忆。如果仍不足，至多调用一次规模统计、一次正文读取（相关章节、范围或全文三选一）以及一次相关批注读取。完成这些读取后必须立即停止探索并调用结束工具；不得穷举人物、意象或关键词，不得让作者长时间等待。" }
  ],
  context: {
    contributors: commonContributors,
    availableSources: ["manuscript", "story-info", "author-annotations", "project-memory"]
  },
  tools: questionReadGrants,
  primaryTerminal: {
    name: "present_stuck_question",
    description: "Present one grounded recognition and one consequential question to the author.",
    input: questionResultSchema
  },
  providerRequirements: ["native-tools", "required-tool-choice"],
  activityMappingKey: "stuck-question"
};

export const stuckNoteTask: TaskProfile<StuckNoteTaskInput, StuckNoteResult> = {
  id: "stuck-note",
  version: "2",
  input: noteInputSchema,
  objective: "根据作者当前的困难和回答，生成一条适合显示在所选正文旁边的简洁、可编辑文边标注。",
  instructions: [
    { id: "authority", text: "作者当前的回答具有最高权威。忠实保留其含义；如果旧上下文与当前回答冲突，以当前回答为准。" },
    { id: "note", text: "只返回一条直接回应作者困难、并体现作者回答的文边标注。内容应具体、清楚，放在所选正文旁边即可理解。不要继续提问，不要生成正文，不要把回答扩张成全项目写作意图，也不要提出或修改项目记忆。" },
    { id: "scope", text: "只使用当前选区、附近正文、产品会话明确传入的状态和已经提供的项目上下文。不要继续读取或探索，立即用结束工具提交文边标注。" }
  ],
  context: {
    contributors: [...commonContributors, STUCK_SESSION_CONTEXT_ID],
    availableSources: ["manuscript", "story-info", "author-annotations", "project-memory"]
  },
  tools: [],
  primaryTerminal: {
    name: "propose_marginal_note",
    description: "Propose one concise marginal note for the author to explicitly save or discard.",
    input: noteResultSchema
  },
  providerRequirements: ["native-tools", "required-tool-choice"],
  activityMappingKey: "stuck-note"
};

function grant(toolName: string, access: ToolGrant["access"][number]): ToolGrant {
  return { toolName, access: [access], allowedEffects: ["none"] };
}
