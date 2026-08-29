import { z } from "zod";
import type { TaskProfile } from "./TaskProfile";
import type { JsonObject, JsonValue } from "../shared/json";

const stuckOutputSchema = z.object({
  recognition: z.string().min(1).max(240),
  question: z.string().max(240).nullable(),
  intent: z.string().max(500).nullable(),
  done: z.boolean()
});

const stuckOutputJsonSchema: JsonObject = {
  type: "object",
  properties: {
    recognition: { type: "string", minLength: 1, maxLength: 240 },
    question: { anyOf: [{ type: "string", maxLength: 240 }, { type: "null" }] },
    intent: { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] },
    done: { type: "boolean" }
  },
  required: ["recognition", "question", "intent", "done"],
  additionalProperties: false
};

export type StuckOutput = z.infer<typeof stuckOutputSchema>;

export const stuckProfile: TaskProfile<StuckOutput> = {
  id: "stuck",
  version: 1,
  promptVersion: "stuck-v2",
  schemaVersion: "stuck-output-v1",
  prompt: [
    "Help the author return to writing in their own words. Keep every visible response concise, plain, and low-burden.",
    "Treat the author's diagnosis of being stuck as evidence, not necessarily as the correct diagnosis.",
    "Use available read-only tools as needed. Read project-level intention when such context is available; otherwise do not invent it.",
    "At the start stage, identify one concrete narrative function the selected text already accomplishes, grounded in the text, then ask exactly one consequential focusing question.",
    "Do not force a false either-or when the author's goals can coexist; help establish hierarchy instead.",
    "At the reply stage, use the original difficulty, prior recognition, prior question, and author's answer to return one short, revisable author-intent draft.",
    "Do not rewrite or propose manuscript prose unless the author explicitly asks. Never write or replace manuscript text."
  ].join(" "),
  tools: ["readSelection", "readNearbyText", "readDocument", "readAuthorNotes"],
  outputSchema: stuckOutputJsonSchema,
  limits: {
    maxSteps: 4,
    maxToolCalls: 8,
    maxTimeMs: 30_000,
    maxInputTokens: 4_000,
    maxOutputTokens: 500
  },
  capabilities: ["manuscript:read", "author-annotations:read"],
  parseOutput(value: JsonValue): StuckOutput {
    return stuckOutputSchema.parse(value);
  }
};
