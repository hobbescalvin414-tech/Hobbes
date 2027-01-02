import type { Node } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import type { WritingBatch, WritingEdit } from "../../../shared/writing";

type Action = WritingEdit["source"];

export function editBetween(before: Node, after: Node, source: Action, transaction?: Transaction): WritingEdit | undefined {
  const step = transaction?.steps.length === 1 && transaction.doc === after && transaction.before === before
    ? transaction.steps[0] : undefined;
  let from: number, to: number, end: number;
  // A repeated character can have several valid diffs. Keep the actual cursor location.
  if (step instanceof ReplaceStep) {
    from = step.from;
    to = step.to;
    end = from + step.slice.size;
  } else {
    const start = before.content.findDiffStart(after.content);
    const ends = before.content.findDiffEnd(after.content);
    if (start === null || !ends) return;
    const overlap = Math.max(0, start - Math.min(ends.a, ends.b));
    from = start;
    to = ends.a + overlap;
    end = ends.b + overlap;
  }
  const old = before.slice(from, to);
  const next = after.slice(from, end);
  if (old.eq(next)) return;
  if (source === "input") {
    if (old.openStart || old.openEnd || next.openStart || next.openEnd) source = "paragraph";
    else if (old.size && !next.size) source = transaction?.selection.from === from && transaction.docs.length
      && transaction.getMeta("writingDelete") === "delete" ? "delete" : "backspace";
    else if (old.size) source = before.textBetween(from, to, "\n") === after.textBetween(from, end, "\n") ? "format" : "replace";
  }
  if (((source === "replace" && from === 0) || source === "paste" || source === "drop") &&
    from <= 1 && to >= before.content.size - 1 && before.content.size > 2) source = "whole";
  return { at: Date.now(), source, from, to, before: JSON.stringify(old.toJSON()), after: JSON.stringify(next.toJSON()) };
}

const active = new Set<WritingSession>();

export async function flushWritingHistory(): Promise<void> {
  const done = Promise.all([...active].map(session => session.finish()));
  await Promise.race([done, new Promise(resolve => setTimeout(resolve, 1200))]);
}

type Pending = { batch: WritingBatch; base: Node };

export class WritingSession {
  private readonly sessionId = crypto.randomUUID();
  private readonly tails = new Map<string, { batchId: string; doc: Node }>();
  private current?: Pending;
  private location?: { documentId: string; from: number; to: number };
  private timer?: ReturnType<typeof setTimeout>;
  private queue = Promise.resolve();
  private readonly composers = new Set<() => void>();

  constructor(private readonly projectId: string) {}

  register(commit: () => void) {
    this.composers.add(commit);
    return () => {
      commit();
      this.composers.delete(commit);
      this.flush();
    };
  }

  leave(documentId: string, from?: number, to?: number) {
    const last = this.location;
    if (!last || last.documentId !== documentId ||
        (from !== undefined && to !== undefined && from <= last.to && to >= last.from)) return;
    this.location = undefined;
    this.flush();
    const previous = this.tails.get(documentId)?.batchId;
    this.queue = this.queue.then(async () => {
      try {
        await window.hobbes.recordWriting({ projectId: this.projectId, documentId, sessionId: this.sessionId,
          batchId: crypto.randomUUID(), previous, edits: [], seal: true });
      } catch { /* The next observation or session end seals any remaining prefix. */ }
    });
  }

  add(documentId: string, before: Node, after: Node, edit: WritingEdit) {
    active.add(this);
    if (this.location && this.location.documentId !== documentId) this.leave(this.location.documentId);
    this.leave(documentId, edit.from, edit.to);
    this.location = { documentId, from: edit.from, to: edit.to + after.content.size - before.content.size };
    const tail = this.tails.get(documentId);
    const gap = tail && tail.doc !== before && !tail.doc.eq(before);
    const separate = edit.source === "whole";
    if (gap || separate || this.current?.batch.documentId !== documentId) this.flush();
    if (!this.current) {
      const batch: WritingBatch = {
        projectId: this.projectId, documentId, sessionId: this.sessionId, batchId: crypto.randomUUID(),
        previous: tail?.batchId, gap, edits: []
      };
      this.current = { base: before, batch };
      this.timer = setTimeout(() => this.flush(), 200);
    }
    this.current.batch.edits.push(edit);
    this.tails.set(documentId, { batchId: this.current.batch.batchId, doc: after });
    if (separate || this.current.batch.edits.length >= 64) this.flush();
    if (["replace", "paste", "drop", "cut", "paragraph", "whole"].includes(edit.source) ||
        (edit.source === "composition" && edit.from !== edit.to)) this.leave(documentId);
  }

  flush() {
    clearTimeout(this.timer);
    if (!this.current) return;
    const { batch, base } = this.current;
    this.current = undefined;
    this.queue = this.queue.then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          if (!batch.previous || batch.gap) batch.checkpoint ??= JSON.stringify(base.toJSON());
          const accepted = await window.hobbes.recordWriting(batch);
          if (accepted) return;
          batch.gap = true;
        } catch {
          await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
        }
      }
      // The next batch will reference a missing predecessor and retry with its own baseline.
    });
  }

  async finish() {
    for (const commit of this.composers) commit();
    this.location = undefined;
    this.flush();
    const documentId = this.tails.keys().next().value;
    if (!documentId) return;
    this.tails.clear();
    this.queue = this.queue.then(async () => {
      try {
        await window.hobbes.recordWriting({ projectId: this.projectId, documentId, sessionId: this.sessionId,
          batchId: crypto.randomUUID(), edits: [], end: true });
      } catch { /* A closed renderer is treated as an interrupted session. */ }
    });
    const done = this.queue;
    await done;
    if (this.queue === done && !this.current) active.delete(this);
  }
}

export class WritingCapture {
  private composition?: { before: Node; after: Node };
  private composing = false;
  private timer?: ReturnType<typeof setTimeout>;
  private forward = false;

  constructor(private readonly session: WritingSession, private readonly documentId: string) {}

  key(key: string) { this.forward = key === "Delete"; }

  start() {
    this.commit();
    this.composing = true;
  }

  end() {
    this.composing = false;
    // Chromium may dispatch the committed transaction immediately after compositionend.
    this.timer = setTimeout(this.commit, 25);
  }

  commit = () => {
    clearTimeout(this.timer);
    this.timer = undefined;
    const pending = this.composition;
    if (!pending || this.composing) return;
    this.composition = undefined;
    this.record(pending.before, pending.after, "composition");
  };

  update(tr: Transaction, after: Node, composing: boolean) {
    if (!tr.docChanged && tr.selectionSet && !this.composing && !composing && !this.timer) {
      this.session.leave(this.documentId, tr.selection.from, tr.selection.to);
    }
    if (!tr.docChanged || tr.getMeta("preventUpdate")) return;
    if (this.composing || composing || this.timer || tr.getMeta("composition") !== undefined) {
      this.composition = { before: this.composition?.before ?? tr.before, after };
      if (!this.composing && !this.timer) this.end();
      return;
    }
    const history = tr.getMeta("history$");
    const event = tr.getMeta("uiEvent");
    const source = history ? (history.redo ? "redo" : "undo")
      : event === "paste" || event === "drop" || event === "cut" ? event : "input";
    if (this.forward) tr.setMeta("writingDelete", "delete");
    this.forward = false;
    this.record(tr.before, after, source, tr);
  }

  private record(before: Node, after: Node, source: Action, tr?: Transaction) {
    try {
      const edit = editBetween(before, after, source, tr);
      if (edit) this.session.add(this.documentId, before, after, edit);
    } catch { /* Preserve editing and let the next transaction restart the chain. */ }
  }
}
