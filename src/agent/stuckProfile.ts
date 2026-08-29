import { z } from "zod";
import type { TaskProfile } from "./TaskProfile";
import type { JsonObject, JsonValue } from "../shared/json";

const stuckOutputSchema = z.object({
  recognition: z.string().min(1).max(240),
  question: z.string().max(240).nullable(),
  intent: z.string().max(500).nullable(),
  done: z.boolean(),
  memoryCandidate: z.object({
    topicKey: z.string().trim().min(1).max(80),
    kind: z.enum(["intent", "constraint", "open-question"]),
    statement: z.string().min(1).max(400),
    certainty: z.enum(["confirmed", "likely", "tentative"]),
    authorQuote: z.string().min(1).max(500)
  }).nullable()
});

const stuckOutputJsonSchema: JsonObject = {
  type: "object",
  properties: {
    recognition: { type: "string", minLength: 1, maxLength: 240 },
    question: { anyOf: [{ type: "string", maxLength: 240 }, { type: "null" }] },
    intent: { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] },
    done: { type: "boolean" },
    memoryCandidate: {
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
    }
  },
  required: ["recognition", "question", "intent", "done", "memoryCandidate"],
  additionalProperties: false
};

export type StuckOutput = z.infer<typeof stuckOutputSchema>;

export const stuckProfile: TaskProfile<StuckOutput> = {
  id: "stuck",
  version: 2,
  promptVersion: "stuck-v3",
  schemaVersion: "stuck-output-v2",
  prompt: [
    "Help the author return to writing in their own words. Keep every visible response concise, plain, and low-burden.",
    "Treat the author's diagnosis of being stuck as evidence, not necessarily as the correct diagnosis.",
    "Use available read-only tools as needed. Read project-level intention when such context is available; otherwise do not invent it.",
    "At the start stage, identify one concrete narrative function the selected text already accomplishes, grounded in the text, then ask exactly one consequential focusing question.",
    "Do not force a false either-or when the author's goals can coexist; help establish hierarchy instead.",
    "At the reply stage, use the original difficulty, prior recognition, prior question, and author's answer to return one short, revisable author-intent draft.",
    "Project memory is an older, revisable working hypothesis. Current author statements, current manuscript, and author annotations override it; surface conflicts instead of silently resolving them.",
    "Set memoryCandidate only when authorReply explicitly states reusable project intent, a constraint, or an open question. statement and authorQuote must contain the same sufficiently complete verbatim passage from authorReply; do not paraphrase it. Never persist your own inference as memory.",
    "Do not rewrite or propose manuscript prose unless the author explicitly asks. Never write or replace manuscript text."
  ].join(" "),
  tools: ["readSelection", "readNearbyText", "readDocument", "readAuthorNotes", "readProjectMemory"],
  outputSchema: stuckOutputJsonSchema,
  limits: {
    maxSteps: 4,
    maxToolCalls: 8,
    maxTimeMs: 30_000,
    maxInputTokens: 4_000,
    maxOutputTokens: 500
  },
  capabilities: ["manuscript:read", "author-annotations:read", "project-memory:read"],
  parseOutput(value: JsonValue): StuckOutput {
    return stuckOutputSchema.parse(value);
  }
};
