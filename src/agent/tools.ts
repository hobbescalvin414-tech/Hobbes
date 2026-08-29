import { getDocumentText } from "../domain/document";
import { ToolRegistry, type ToolContext } from "./ToolRegistry";
import type { ProjectMemoryKind } from "../domain/memory";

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

function parseMemoryInput(input: unknown): { kind?: ProjectMemoryKind; topicKey?: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("Memory query must be an object");
  const value = input as Record<string, unknown>;
  const kind = value.kind;
  if (kind !== undefined && kind !== "intent" && kind !== "constraint" && kind !== "open-question") {
    throw new Error("Unsupported memory kind");
  }
  if (value.topicKey !== undefined && typeof value.topicKey !== "string") throw new Error("Memory topic must be text");
  return { kind, topicKey: typeof value.topicKey === "string" ? value.topicKey.trim().slice(0, 80) : undefined };
}

export function createTools(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.add({
    name: "readSelection",
    description: "Read the exact manuscript text selected by the author.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    maxCalls: 1,
    capability: "manuscript:read",
    parseInput: parseEmptyInput,
    run: (_input, context) => context.anchor.quote
  });
  tools.add({
    name: "readNearbyText",
    description: "Read a bounded window of manuscript text around the selected passage.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    maxCalls: 1,
    capability: "manuscript:read",
    parseInput: parseEmptyInput,
    run: (_input, context) => nearbyText(context)
  });
  tools.add({
    name: "readDocument",
    description: "Read the current saved chapter when local context is insufficient.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    maxCalls: 1,
    capability: "manuscript:read",
    parseInput: parseEmptyInput,
    run: (_input, context) => getDocumentText(context.document.content)
  });
  tools.add({
    name: "readAuthorNotes",
    description: "Read author-owned notes and confirmed intentions for the current chapter.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    maxCalls: 1,
    capability: "author-annotations:read",
    parseInput: parseEmptyInput,
    run: (_input, context) =>
      context.store
        .listAnnotations(context.document.id)
        .filter((item) => item.kind === "author-intent" || item.kind === "author-note")
        .map((item) => item.text)
  });
  tools.add({
    name: "readProjectMemory",
    description: "Read more active, revisable project-memory items when the bounded digest is insufficient.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["intent", "constraint", "open-question"] },
        topicKey: { type: "string", maxLength: 80 }
      },
      additionalProperties: false
    },
    maxCalls: 1,
    capability: "project-memory:read",
    parseInput: parseMemoryInput,
    run: (input, context) => {
      const query = input as { kind?: ProjectMemoryKind; topicKey?: string };
      return context.store.getProjectMemory(context.document.projectId).items
        .filter((item) => !query.kind || item.kind === query.kind)
        .filter((item) => !query.topicKey || item.topicKey.includes(query.topicKey))
        .slice(0, 20)
        .map((item) => ({
          id: item.id,
          topicKey: item.topicKey,
          kind: item.kind,
          statement: item.statement.slice(0, 500),
          certainty: item.certainty,
          source: item.source,
          lastConfirmedAt: item.lastConfirmedAt ?? null
        }));
    }
  });
  return tools;
}
