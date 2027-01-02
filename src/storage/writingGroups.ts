import { createHash } from "node:crypto";
import { getSchema } from "@tiptap/core";
import { Slice, type Node } from "@tiptap/pm/model";
import { StarterKit } from "@tiptap/starter-kit";
import { paragraphAlignment } from "../shared/formatting";
import type { WritingEdit } from "../shared/writing";

const schema = getSchema([StarterKit, paragraphAlignment]);
export const parseDoc = (value: string): Node => schema.nodeFromJSON(JSON.parse(value));
export const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export type HistoryGroup = {
  id: string;
  seq: number;
  documentId: string;
  sessionId: string;
  at: number;
  from: number;
  to: number;
  depth: 2;
  children: number;
  variants: number;
  returns: number;
  added: number;
  removed: number;
  changed: boolean;
  previous?: string;
  attempt?: string;
  length: number;
  source: string;
};

export type HistoryItem = {
  id: string;
  seq: number;
  at: number;
  from: number;
  to: number;
  depth: number;
  children: number;
  before: string;
  after: string;
  context: string;
  source: string;
  length: number;
  truncated: boolean;
};

export type Change = {
  seq: number;
  at: number;
  source: WritingEdit["source"];
  from: number;
  to: number;
  end: number;
  before: Node;
  after: Node;
};

export function applyEdits(doc: Node, edits: WritingEdit[], first: number): Change[] {
  return edits.map(({ from, to, before, after, source, at }, index) => {
    if (!doc.slice(from, to).eq(Slice.fromJSON(schema, JSON.parse(before)))) throw new Error("修改位置与底稿不符。");
    const slice = Slice.fromJSON(schema, JSON.parse(after));
    const prior = doc;
    doc = doc.replace(from, to, slice);
    return { seq: first + index, at, source, from, to, end: from + slice.size, before: prior, after: doc };
  });
}

type Span = { from: number; to: number };
export type Anchor = Span & { id: string; hash: string; variants?: string[] };
export type Stroke = Span & { first: number; last: number; end: number };
type Draft = Span & { strokes: Stroke[]; previous?: string; variants?: string[] };

function text(doc: Node, from: number, to: number): string {
  const value = doc.textBetween(from, to, "\n", "\n");
  if (to === from) return "";
  if (!value && doc.resolve(from).parent !== doc.resolve(to).parent) return "\n";
  let result = "";
  let block = false;
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isTextblock) {
      if (block) result += "\n";
      block = true;
      if (node.attrs.textAlign === "center") result += "〔居中〕";
    } else if (node.isText) {
      const piece = node.text!.slice(Math.max(0, from - pos), to - pos);
      result += node.marks.some(mark => mark.type.name === "strike") ? "<del>" + piece + "</del>" : piece;
    } else if (node.isLeaf) result += "\n";
  });
  return result || value;
}

function excerpt(value: string, size: number) {
  return value.length <= size ? value : Array.from(value.slice(0, size)).filter(c => !/^[\ud800-\udfff]$/.test(c)).join("") + "…";
}

export function describe(id: string, first: Change, last = first, span?: Stroke): HistoryItem {
  const { from, to, end } = span ?? first;
  const before = text(first.before, from, to);
  const after = text(last.after, from, end);
  const left = Math.max(0, from - 64);
  const right = Math.min(last.after.content.size, end + 64);
  const context = text(last.after, left, from).replace(/^[\udc00-\udfff]/, "") + "〔此处〕"
    + text(last.after, end, right).replace(/[\ud800-\udbff]$/, "");
  return {
    id, seq: first.seq, at: first.at, from, to, depth: span ? 1 : 0, children: span ? last.seq - first.seq + 1 : 0,
    before: excerpt(before, 512), after: excerpt(after, 512), source: first.source, context,
    length: before.length + after.length, truncated: before.length > 512 || after.length > 512
  };
}

const typing = (change: Change) => (change.source === "input" || change.source === "composition") && change.from === change.to;
function strokes(changes: Change[]) {
  const result: Stroke[] = [];
  let prior: Change | undefined;
  for (const change of changes) {
    const { seq, from, to, end, source } = change;
    const stroke = result.at(-1);
    if (stroke && prior && prior.seq + 1 === seq && change.at - prior.at <= 4000) {
      if (typing(prior) && typing(change) && from === prior.end) {
        stroke.end = end;
        stroke.last = seq;
        prior = change;
        continue;
      }
      if (prior.source === source && ((source === "backspace" && to === prior.from) || (source === "delete" && from === prior.from))) {
        stroke.from = from;
        stroke.end = from;
        if (source === "delete") stroke.to += to - from;
        stroke.last = seq;
        prior = change;
        continue;
      }
    }
    result.push({ first: seq, last: seq, from, to, end });
    prior = change;
  }
  return result;
}

function overlaps(span: Span, edit: Stroke) {
  return edit.from <= span.to && edit.to >= span.from &&
    (edit.from === edit.to || span.from === span.to || (edit.from < span.to && edit.to > span.from));
}

function shift(span: Span, edit: Stroke) {
  if (span.from >= edit.to) {
    span.from += edit.end - edit.to;
    span.to += edit.end - edit.to;
  }
}

function contentHash(doc: Node, span: Span) {
  return fingerprint(doc.slice(span.from, span.to).toJSON());
}

// Strokes retain only sequence references and coordinates. Widen earlier versions to
// the same logical interval when a later replacement covers more of the sentence.
export function groupChanges(changes: Change[], documentId: string, sessionId: string, anchors: Anchor[]) {
  const bySeq = new Map(changes.map(change => [change.seq, change]));
  const drafts: Draft[] = [];
  const open: Draft[] = [];
  for (const stroke of strokes(changes)) {
    const change = bySeq.get(stroke.first)!;
    const boundary = change.source === "paragraph";
    let match: Draft | undefined;
    let previous: Anchor | undefined;
    for (let i = open.length - 1; i >= 0; i--) {
      const draft = open[i];
      if (!overlaps(draft, stroke)) shift(draft, stroke);
      else {
        open.splice(i, 1);
        if (!boundary && !match) match = draft;
      }
    }
    for (let i = anchors.length - 1; i >= 0; i--) {
      const anchor = anchors[i];
      if (!overlaps(anchor, stroke)) shift(anchor, stroke);
      else {
        if (!boundary && anchor.to <= change.before.content.size && contentHash(change.before, anchor) === anchor.hash) previous ??= anchor;
        anchors.splice(i, 1);
      }
    }
    if (!match) {
      match = { from: stroke.from, to: stroke.to, strokes: [], previous: previous?.id,
        variants: previous && previous.from === stroke.from && previous.to === stroke.to ? previous.variants : undefined };
      drafts.push(match);
    }
    const left = Math.max(0, match.from - stroke.from);
    const right = Math.max(0, stroke.to - match.to);
    if (left || right) {
      match.variants = undefined;
      for (const earlier of match.strokes) {
        earlier.from -= left;
        earlier.to += right;
        earlier.end += right;
      }
    }
    const from = Math.min(match.from, stroke.from);
    const to = Math.max(match.to, stroke.to);
    const end = to + stroke.end - stroke.to;
    match.strokes.push({ ...stroke, from, to, end });
    match.from = from;
    match.to = end;
    if (!boundary) open.push(match);
  }
  const lastDoc = changes.at(-1)!.after;
  return drafts.map(draft => {
    const first = draft.strokes[0];
    const initial = bySeq.get(first.first)!;
    const id = "H" + first.first;
    const start = contentHash(initial.before, first);
    const seen = new Set([...(draft.variants ?? []), start]);
    let final = start, returns = 0, length = 0, added = 0, removed = 0;
    for (const span of draft.strokes) {
      const begin = bySeq.get(span.first)!;
      const finish = bySeq.get(span.last)!;
      const hash = contentHash(finish.after, { from: span.from, to: span.end });
      if (hash !== final && seen.has(hash)) returns++;
      seen.add(hash);
      final = hash;
      length += span.end + span.to - span.from * 2;
      for (let seq = span.first; seq <= span.last; seq++) {
        const event = bySeq.get(seq)!;
        if (event.source !== "format") {
          added += Array.from(event.after.textBetween(event.from, event.end, "\n", "\n")).length;
          removed += Array.from(event.before.textBetween(event.from, event.to, "\n", "\n")).length;
        }
      }
      if (span.from < 0 || span.to > begin.before.content.size) throw new Error("改写范围不匹配。");
    }
    if (open.includes(draft)) anchors.push({ id, from: draft.from, to: draft.to, hash: contentHash(lastDoc, draft),
      variants: [...seen] });
    const summary: HistoryGroup = {
      id, seq: first.first, documentId, sessionId, at: initial.at, from: first.from, to: first.to, depth: 2,
      children: draft.strokes.length, variants: seen.size, returns, added, removed, changed: final !== start,
      previous: draft.previous, length, source: initial.source
    };
    return { summary, strokes: draft.strokes };
  });
}
