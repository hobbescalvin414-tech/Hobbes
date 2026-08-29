import { z } from "zod";
import type { TaskProfile } from "./TaskProfile";
import type { JsonObject, JsonValue } from "../shared/json";

const memoryCandidateSchema = z.object({
  topicKey: z.string().trim().min(1).max(80),
  kind: z.enum(["intent", "constraint", "open-question"]),
  statement: z.string().min(1).max(400),
  certainty: z.enum(["confirmed", "likely", "tentative"]),
  authorQuote: z.string().min(1).max(500)
}).strict();

const memoryCandidateJsonSchema: JsonObject = {
  anyOf: [{
    type: "object",
    properties: {
      topicKey: { type: "string", minLength: 1, maxLength: 80 },
      kind: { type: "string", enum: ["intent", "constraint", "open-question"] },
      statement: { type: "string", minLength: 1, maxLength: 400 },
      certainty: { type: "string", enum: ["confirmed", "likely", "tentative"] },
      authorQuote: { type: "string", minLength: 1, maxLength: 500 }
    },
    required: ["topicKey", "kind", "statement", "certainty", "authorQuote"],
    additionalProperties: false
  }, { type: "null" }]
};

const questionSchema = z.object({
  recognition: z.string().min(1).max(240),
  question: z.string().min(1).max(240)
}).strict();

const intentSchema = z.object({
  intent: z.string().min(1).max(500),
  memoryCandidate: memoryCandidateSchema.nullable()
}).strict();

export type StuckQuestionOutput = z.infer<typeof questionSchema>;
export type StuckIntentOutput = z.infer<typeof intentSchema>;

const sharedTools = ["readSelection", "readNearbyText", "readDocument", "readAuthorNotes", "readProjectMemory"];
const sharedCapabilities = ["manuscript:read", "author-annotations:read", "project-memory:read"];
const sharedLimits = {
  maxExplorationSteps: 5,
  maxToolCalls: 10,
  maxRepairAttempts: 2,
  maxTimeMs: 30_000,
  maxInputTokens: 4_000,
  maxOutputTokens: 500
};

export const stuckQuestionProfile: TaskProfile<StuckQuestionOutput> = {
  id: "stuck-question",
  version: 3,
  promptVersion: "stuck-question-v1",
  schemaVersion: "present-stuck-question-v1",
  prompt: [
    "Help the author return to writing in their own words. Keep the visible response concise, plain, and low-burden.",
    "Treat the author's diagnosis of being stuck as evidence, not necessarily as the correct diagnosis.",
    "Use the read-only tools when needed. Project memory is older, revisable context; current author statements, manuscript, and author annotations override it.",
    "Identify one concrete narrative function the selected text already accomplishes, grounded in the text, then ask exactly one consequential focusing question.",
    "Do not force a false either-or when the author's goals can coexist; help establish hierarchy instead.",
    "When ready, call present_stuck_question exactly once and alone. Plain text cannot complete the task.",
    "Do not rewrite or propose manuscript prose. Never write or replace manuscript text."
  ].join(" "),
  tools: sharedTools,
  completionTool: {
    name: "present_stuck_question",
    description: "Finish the first Stuck? turn with grounded recognition and exactly one focusing question.",
    inputSchema: {
      type: "object",
      properties: {
        recognition: { type: "string", minLength: 1, maxLength: 240 },
        question: { type: "string", minLength: 1, maxLength: 240 }
      },
      required: ["recognition", "question"],
      additionalProperties: false
    },
    parseInput(value: JsonValue): StuckQuestionOutput {
      return questionSchema.parse(value);
    }
  },
  limits: sharedLimits,
  capabilities: sharedCapabilities
};

export const stuckIntentProfile: TaskProfile<StuckIntentOutput> = {
  id: "stuck-intent",
  version: 3,
  promptVersion: "stuck-intent-v1",
  schemaVersion: "propose-author-intent-v1",
  prompt: [
    "Help the author return to writing in their own words. Close the exchange with one concise, revisable author-intent draft.",
    "Use the original difficulty, prior recognition, prior question, and current author reply. Current author statements override manuscript, annotations, and older project memory.",
    "Set memoryCandidate only when authorReply explicitly states reusable project intent, a constraint, or an open question.",
    "For a memory candidate, statement and authorQuote must contain the same sufficiently complete verbatim passage from authorReply. Never persist your own inference as memory.",
    "When ready, call propose_author_intent exactly once and alone. Plain text cannot complete the task.",
    "Do not ask another question, rewrite manuscript prose, or replace manuscript text."
  ].join(" "),
  tools: sharedTools,
  completionTool: {
    name: "propose_author_intent",
    description: "Finish the second Stuck? turn with an intent draft and an optional author-grounded memory candidate.",
    inputSchema: {
      type: "object",
      properties: {
        intent: { type: "string", minLength: 1, maxLength: 500 },
        memoryCandidate: memoryCandidateJsonSchema
      },
      required: ["intent", "memoryCandidate"],
      additionalProperties: false
    },
    parseInput(value: JsonValue): StuckIntentOutput {
      return intentSchema.parse(value);
    }
  },
  limits: sharedLimits,
  capabilities: sharedCapabilities
};

export const stuckProfile = stuckQuestionProfile;
