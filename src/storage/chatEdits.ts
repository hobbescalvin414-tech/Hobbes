import { diffArrays } from "diff";
import type { DatabaseSync } from "node:sqlite";
import type { Document } from "../domain/document";
import { projectManuscriptParagraphs } from "../domain/manuscript";
import { hobbesText } from "../runtime/projectContext/manuscript";

export function lines(doc: Document) {
  const text = hobbesText(doc);
  return projectManuscriptParagraphs(doc.content).map((p) => text.slice(p.startChar, p.endChar));
}

// Persist only changed intervals. An interrupted chain cannot supply a timestamp.
export function recordEdit(db: DatabaseSync, before: Document, after: Document) {
  const chunks = diffArrays(lines(before), lines(after), { maxEditLength: 400, timeout: 15 });
  if (!chunks) return;
  let pos = 1;
  const delta: number[][] = [];
  for (const part of chunks) {
    if (part.added || part.removed) delta.push([pos, part.added ? part.count : -part.count]);
    if (!part.added) pos += part.count;
  }
  db.prepare("INSERT INTO chat_edits VALUES (?,?,?,?)").run(
    after.id,
    after.revision,
    after.updatedAt,
    JSON.stringify(delta)
  );
}

export function traceRange(
  db: DatabaseSync,
  id: string,
  revision: number,
  current: number,
  start: number,
  end: number
) {
  const rows = db
    .prepare(
      "SELECT revision,at,delta FROM chat_edits WHERE document_id=? AND revision>? AND revision<=? ORDER BY revision"
    )
    .all(id, revision, current);
  if (rows.length !== current - revision) return;
  let at: string | undefined;
  for (const row of rows) {
    let shift = 0;
    for (const [old, n] of JSON.parse(String(row.delta)) as number[][]) {
      const p = old + shift;
      if (n < 0) {
        if (p <= end && p - n > start) at = String(row.at);
        start -= Math.max(0, Math.min(-n, start - p));
        end -= Math.max(0, Math.min(-n, end - p + 1));
      } else if (p === start && end < start) {
        end += n;
        at = String(row.at);
      } else if (p <= start) {
        start += n;
        end += n;
      } else if (p <= end) {
        end += n;
        at = String(row.at);
      }
      shift += n;
    }
  }
  return { start, end, at };
}
