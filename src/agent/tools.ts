import { getDocumentText } from "../domain/document";
import { ToolRegistry, type ToolContext } from "./ToolRegistry";

function parseEmptyInput(input: unknown): Record<string, never> {
  if (typeof input !== "object" || input === null || Array.isArray(input) || Object.keys(input).length > 0) {
    throw new Error("Tool input must be an empty object");
  }
  return {};
}

function nearbyText(context: ToolContext): string {
  const text = getDocumentText(context.document.content);
  let quoteIndex = text.indexOf(context.anchor.quote);
  if (quoteIndex >= 0) {
    const expectedIndex = Math.max(0, context.anchor.from - 1);
    let nextIndex = text.indexOf(context.anchor.quote, quoteIndex + 1);
    while (nextIndex >= 0) {
      if (Math.abs(nextIndex - expectedIndex) < Math.abs(quoteIndex - expectedIndex)) {
        quoteIndex = nextIndex;
      }
      nextIndex = text.indexOf(context.anchor.quote, nextIndex + 1);
    }
  }
  if (quoteIndex < 0) {
    return text.slice(0, 800);
  }
  const start = Math.max(0, quoteIndex - 320);
  const end = Math.min(text.length, quoteIndex + context.anchor.quote.length + 320);
  return text.slice(start, end);
}

export function createTools(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.add({
    name: "readSelection",
    description: "Read the exact manuscript text selected by the author.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    capability: "manuscript:read",
    parseInput: parseEmptyInput,
    run: (_input, context) => context.anchor.quote
  });
  tools.add({
    name: "readNearbyText",
    description: "Read a bounded window of manuscript text around the selected passage.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    capability: "manuscript:read",
    parseInput: parseEmptyInput,
    run: (_input, context) => nearbyText(context)
  });
  tools.add({
    name: "readDocument",
    description: "Read the current saved chapter when local context is insufficient.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    capability: "manuscript:read",
    parseInput: parseEmptyInput,
    run: (_input, context) => getDocumentText(context.document.content)
  });
  tools.add({
    name: "readAuthorNotes",
    description: "Read author-owned notes and confirmed intentions for the current chapter.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    capability: "author-annotations:read",
    parseInput: parseEmptyInput,
    run: (_input, context) =>
      context.store
        .listAnnotations(context.document.id)
        .filter((item) => item.kind === "author-intent" || item.kind === "author-note")
        .map((item) => item.text)
  });
  return tools;
}
