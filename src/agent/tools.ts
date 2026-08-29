import { getDocumentText } from "../domain/document";
import { ToolRegistry, type ToolContext } from "./ToolRegistry";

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
    permission: "readDocument",
    run: (_input, context) => context.anchor.quote
  });
  tools.add({
    name: "readNearbyText",
    permission: "readDocument",
    run: (_input, context) => nearbyText(context)
  });
  tools.add({
    name: "readDocument",
    permission: "readDocument",
    run: (_input, context) => getDocumentText(context.document.content)
  });
  tools.add({
    name: "readAuthorNotes",
    permission: "readDocument",
    run: (_input, context) =>
      context.store
        .listAnnotations(context.document.id)
        .filter((item) => item.kind === "author-intent" || item.kind === "author-note")
        .map((item) => item.text)
  });
  return tools;
}
