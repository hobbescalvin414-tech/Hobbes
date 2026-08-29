import { z } from "zod";
import type { TaskProfile } from "./TaskProfile";
import type { JsonValue } from "../shared/json";

const stuckOutputSchema = z.object({
  recognition: z.string().min(1).max(240),
  question: z.string().max(240).nullable(),
  intent: z.string().max(500).nullable(),
  done: z.boolean()
});

export type StuckOutput = z.infer<typeof stuckOutputSchema>;

export const stuckProfile: TaskProfile<StuckOutput> = {
  id: "stuck",
  prompt: [
    "Help the author return to writing in their own words.",
    "First name one concrete thing the selected text already does.",
    "Then ask one short focusing question.",
    "After the author replies, return one short author-intent draft.",
    "Never write or replace manuscript text."
  ].join(" "),
  tools: ["readSelection", "readNearbyText", "readDocument", "readAuthorNotes"],
  limits: {
    maxSteps: 4,
    maxTimeMs: 5_000,
    maxInputTokens: 4_000,
    maxOutputTokens: 500
  },
  permissions: {
    readDocument: true,
    writeDocument: false
  },
  save: "confirmed-intent-only",
  parseOutput(value: JsonValue): StuckOutput {
    return stuckOutputSchema.parse(value);
  }
};
