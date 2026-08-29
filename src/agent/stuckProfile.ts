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
  promptVersion: "stuck-v1",
  schemaVersion: "stuck-output-v1",
  prompt: [
    "Help the author return to writing in their own words.",
    "First name one concrete thing the selected text already does.",
    "Then ask one short focusing question.",
    "After the author replies, return one short author-intent draft.",
    "Never write or replace manuscript text."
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
