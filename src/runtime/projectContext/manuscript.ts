import type { Annotation } from "../../domain/annotation";
import type { Document } from "../../domain/document";
import { projectManuscript, utf16OffsetToCodePointOffset, visitManuscriptText } from "../../domain/manuscript";

// Insert marks only after locating the excerpt in the original text.
export function hobbesText(document?: Document) {
  const characters: string[] = [];
  const struck = new Set<number>();
  if (document) visitManuscriptText(document.content, (part, deleted) => {
    for (const character of part) {
      if (deleted) struck.add(characters.length);
      characters.push(character);
    }
  });
  const text = characters.join("");

  function slice(start: number, end: number): string {
    if (!struck.size) return characters.slice(start, end).join("");
    let result = "";
    let deleting = false;
    for (let i = start; i < end; i++) {
      const deleted = struck.has(i);
      if (deleted !== deleting) result += deleted ? "<del>" : "</del>";
      deleting = deleted;
      result += characters[i];
    }
    return deleting ? result + "</del>" : result;
  }

  function quote(value: string, offset = text.indexOf(value)): string {
    if (!struck.size || offset < 0 || !text.startsWith(value, offset)) return value;
    const start = utf16OffsetToCodePointOffset(text, offset);
    return slice(start, start + [...value].length);
  }

  return { text, characters, length: characters.length, slice, quote, hasStrikes: struck.size > 0 };
}

export function markAnnotationQuotes(items: Annotation[], documents: Document[]): Annotation[] {
  const quotes = new Map<string, string>();
  for (const document of documents) {
    const notes = items.filter(item => item.documentId === document.id);
    if (!notes.length) continue;
    const manuscript = hobbesText(document);
    if (!manuscript.hasStrikes) continue;
    const positions = projectManuscript(document.content).proseMirrorToUtf16;
    for (const { id, anchor } of notes) {
      const offset = positions.get(anchor.from);
      const start = offset !== undefined && manuscript.text.startsWith(anchor.quote, offset)
        ? offset : manuscript.text.indexOf(anchor.quote);
      if (start >= 0) quotes.set(id, manuscript.quote(anchor.quote, start));
    }
  }
  return items.map(item => quotes.has(item.id)
    ? { ...item, anchor: { ...item.anchor, quote: quotes.get(item.id)! } } : item);
}
