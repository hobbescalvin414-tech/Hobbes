import { diffArrays } from "diff";
import type { DocumentContent } from "./document";
import { currentManuscript, getDocumentText } from "./manuscript";
import { manuscriptWords } from "./wordCount";

export type WritingDay = { day: string; score: number };

export function localDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function writingScore(before: DocumentContent, after: DocumentContent): number {
  const start = currentManuscript(before);
  const end = currentManuscript(after);
  const visible = changes(start.text, end.text);
  // Half credit for writing a word, half for keeping it, half for removing old text.
  const written = start.hasStrikes || end.hasStrikes
    ? changes(getDocumentText(before), getDocumentText(after)).added
    : visible.added;
  return (written + visible.added + visible.removed) / 2;
}

function changes(previous: string, current: string) {
  if (previous === current) return { added: 0, removed: 0 };
  const oldWords = manuscriptWords(previous);
  const newWords = manuscriptWords(current);
  let start = 0;
  let end = oldWords.length;
  let nextEnd = newWords.length;
  while (start < end && oldWords[start] === newWords[start]) start++;
  while (end > start && nextEnd > start && oldWords[end - 1] === newWords[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  let removed = end - start;
  let added = nextEnd - start;
  if (added && removed) {
    const oldPart = oldWords.slice(start, end);
    const newPart = newWords.slice(start, nextEnd);
    const edits = diffArrays(oldPart, newPart, { maxEditLength: 512 });
    const shared = edits
      ? edits.reduce((n, part) => part.added || part.removed ? n : n + part.count, 0)
      : sharedWords(oldPart, newPart);
    added -= shared;
    removed -= shared;
  }
  return { added, removed };
}

// For large rewrites, match remaining words without an expensive edit search.
function sharedWords(before: string[], after: string[]) {
  const counts = new Map<string, number>();
  for (const word of before) counts.set(word, (counts.get(word) ?? 0) + 1);
  let shared = 0;
  for (const word of after) {
    const count = counts.get(word);
    if (count) {
      counts.set(word, count - 1);
      shared++;
    }
  }
  return shared;
}
