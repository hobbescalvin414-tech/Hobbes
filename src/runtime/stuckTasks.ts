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

const intentInputSchema = defineSchema("1", z.object({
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

const intentResultSchema = defineSchema("1", z.object({
  intent: z.string().trim().min(1).max(1_200)
}).strict());

export type StuckQuestionTaskInput = {
  difficulty: string;
  selectedText: string;
  nearbyText: string;
  anchor: z.infer<typeof anchorSchema>;
};

export type StuckIntentTaskInput = StuckQuestionTaskInput & {
  recognition: string;
  question: string;
  authorAnswer: string;
};

export type StuckQuestionResult = { recognition: string; question: string };
export type StuckIntentResult = { intent: string };

export const STUCK_SESSION_CONTEXT_ID = "StuckProductSessionContext";

export const stuckSessionContextContributor: ContextContributor = {
  id: STUCK_SESSION_CONTEXT_ID,
  version: "1",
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

const readGrants: readonly ToolGrant[] = [
  grant("get_manuscript_stats", "manuscript:read"),
  grant("read_full_manuscript", "manuscript:read"),
  grant("read_chapter", "manuscript:read"),
  grant("read_manuscript_range", "manuscript:read"),
  grant("search_manuscript", "manuscript:read"),
  grant("read_annotations", "author-annotations:read"),
  grant("read_project_memory", "project-memory:read")
];

const commonContributors = [
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus,
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby,
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.authorInput,
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations,
  PROJECT_CONTEXT_CONTRIBUTOR_IDS.memory
] as const;

export const stuckQuestionTask: TaskProfile<StuckQuestionTaskInput, StuckQuestionResult> = {
  id: "stuck-question",
  version: "1",
  input: questionInputSchema,
  objective: "Help the author move forward by understanding the selected manuscript passage and isolating one consequential choice.",
  instructions: [
    { id: "grounding", text: "Ground the recognition in specific visible details and relevant project context. Do not invent facts or expose hidden information early." },
    { id: "question", text: "Ask exactly one consequential, open question. Avoid empty encouragement, generic praise, forced binary framing, suggestions disguised as questions, and manuscript rewriting." },
    { id: "scope", text: "Read any chapter, annotation, or project-memory item in the current project when useful. Never propose or perform a manuscript edit." }
  ],
  context: {
    contributors: commonContributors,
    availableSources: ["manuscript", "author-annotations", "project-memory"]
  },
  tools: readGrants,
  primaryTerminal: {
    name: "present_stuck_question",
    description: "Present one grounded recognition and one consequential question to the author.",
    input: questionResultSchema
  },
  providerRequirements: ["native-tools", "required-tool-choice"],
  activityMappingKey: "stuck-question"
};

export const stuckIntentTask: TaskProfile<StuckIntentTaskInput, StuckIntentResult> = {
  id: "stuck-intent",
  version: "1",
  input: intentInputSchema,
  objective: "Turn the author's answer into one concise, editable writing intent without continuing the conversation.",
  instructions: [
    { id: "authority", text: "Treat the author's current answer as highest authority. Preserve its meaning and resolve older context in its favor when they conflict." },
    { id: "intent", text: "Return one concise intent that the author can save or edit. Do not ask another question, produce manuscript prose, or propose project memory." },
    { id: "scope", text: "Use the selected passage, nearby manuscript, explicit product-session state, and current project context only for grounding." }
  ],
  context: {
    contributors: [...commonContributors, STUCK_SESSION_CONTEXT_ID],
    availableSources: ["manuscript", "author-annotations", "project-memory"]
  },
  tools: readGrants,
  primaryTerminal: {
    name: "propose_author_intent",
    description: "Propose one concise author intent for explicit save or discard.",
    input: intentResultSchema
  },
  providerRequirements: ["native-tools", "required-tool-choice"],
  activityMappingKey: "stuck-intent"
};

function grant(toolName: string, access: ToolGrant["access"][number]): ToolGrant {
  return { toolName, access: [access], allowedEffects: ["none"] };
}
