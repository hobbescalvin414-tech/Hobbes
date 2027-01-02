import { z } from "zod";
import type { Annotation, TextAnchor } from "../domain/annotation";
import type { Passage } from "./library";

const id = z.string().min(1).max(120);
const selection = z.strictObject({
  documentId: id,
  from: z.int().nonnegative(),
  to: z.int().positive(),
  quote: z.string().min(1)
});
export const chatCommand = z.strictObject({
  projectId: id,
  input: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("list") }),
    z.strictObject({
      action: z.literal("send"),
      text: z.string().refine((s) => !!s.trim()),
      selection: selection.optional(),
      reference: id.optional()
    }),
    z.strictObject({ action: z.literal("retry"), id }),
    z.strictObject({ action: z.literal("stop") }),
    z.strictObject({ action: z.literal("delete"), id }),
    z.strictObject({ action: z.literal("clear") }),
    z.strictObject({ action: z.literal("adopt"), id }),
    z.strictObject({ action: z.literal("ignore"), id })
  ])
});
export type ChatCommand = z.infer<typeof chatCommand>["input"];
export type Card = { id: string; anchor: TextAnchor; text: string; accepted?: string; ignored?: boolean };
export type PublicTurn = {
  id: string;
  at: string;
  text: string;
  answer?: string;
  reference?: string;
  selection?: TextAnchor;
  attempt: number;
  status: "pending" | "done" | "stopped" | "interrupted" | "failed";
  error?: string;
  activity: string[];
  cards: Card[];
  citations: (Passage & { number?: number })[];
  unavailable?: string[];
};
export type ChatPage = {
  turns: PublicTurn[];
  annotation?: Annotation;
  busy?: boolean;
  stream?: string;
  phase?: string;
};
export type ChatProgress = { projectId: string; id: string; phase: string; stream: string; activity: string[] };
