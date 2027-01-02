import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Node } from "@tiptap/pm/model";
import { isNumberedManuscriptParagraph } from "../domain/manuscript";
import type { Document } from "../domain/document";
import type { WritingBatch } from "../shared/writing";
import {
  type Anchor, type Change, type HistoryGroup, type HistoryItem, type Stroke,
  applyEdits, describe, fingerprint, groupChanges, parseDoc
} from "./writingGroups";

export type { HistoryGroup, HistoryItem } from "./writingGroups";

type Tail = { sessionId: string; batchId: string; doc: Node; steps: number };
type Row = {
  session_id: string;
  document_id: string;
  first_seq: number;
  last_seq: number;
  edits: string;
  checkpoint: string | null;
  gap: number;
  source: string;
};
type SessionSummary = {
  start: string; final: string; changed: boolean; groups: number; rewrites: number;
  added: number; removed: number; anchors: Anchor[]; gap: boolean;
};

const active = `FROM documents d JOIN projects p ON p.id=d.project_id
  WHERE d.project_id=? AND d.id=? AND d.deleted_at IS NULL AND p.deleted_at IS NULL`;

export class WritingHistory {
  private readonly tails = new Map<string, Tail>();
  private readonly frozen = new Map<string, number>();

  constructor(private readonly db: DatabaseSync) {
    // A clean close has an explicit end marker. An interrupted renderer may have
    // lost unacknowledged input even when its last committed batch was valid.
    try {
      db.prepare("UPDATE writing_sessions SET interrupted=1, ended=? WHERE ended IS NULL").run(Date.now());
    } catch { /* A damaged history must not prevent opening a manuscript. */ }
  }

  private next(projectId: string) {
    return Number(this.db.prepare("SELECT last_seq FROM writing_batches WHERE project_id=? ORDER BY first_seq DESC LIMIT 1")
      .get(projectId)?.last_seq ?? 0) + 1;
  }

  baseline(documents: Document[], source: "import" | "recovery") {
    try {
      for (const document of documents) {
        const seq = this.next(document.projectId);
        this.db.prepare(`INSERT INTO writing_batches
          (project_id, document_id, session_id, batch_id, first_seq, last_seq, at, source, checkpoint, edits, sealed)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 1)`)
          .run(document.projectId, document.id, randomUUID(), randomUUID(), seq, seq, Date.now(), source, JSON.stringify(document.content.value));
        this.tails.delete(document.id);
      }
    } catch { /* Import and conflict resolution have already committed independently. */ }
  }

  append(batch: WritingBatch): boolean {
    const { projectId, documentId, sessionId, batchId, edits } = batch;
    if (batch.seal) {
      const tail = this.tails.get(documentId);
      if (edits.length || batch.end || !tail || tail.sessionId !== sessionId || tail.batchId !== batch.previous ||
          !this.db.prepare("SELECT 1 " + active).get(projectId, documentId)) return false;
      this.publish(projectId);
      return true;
    }
    if (batch.end) {
      this.publish(projectId);
      this.db.prepare("UPDATE writing_sessions SET ended=? WHERE project_id=? AND session_id=? AND ended IS NULL")
        .run(Date.now(), projectId, sessionId);
      for (const [id, tail] of this.tails) if (tail.sessionId === sessionId) this.tails.delete(id);
      return true;
    }
    if (!edits.length || !this.db.prepare("SELECT 1 " + active).get(projectId, documentId)) return false;
    if (this.db.prepare("SELECT 1 FROM writing_batches WHERE project_id=? AND batch_id=?").get(projectId, batchId)) return true;
    const tail = this.tails.get(documentId);
    const follows = tail && sessionId === tail.sessionId && batch.previous === tail.batchId && !batch.gap;
    if (!follows && !batch.checkpoint) return false;
    const doc = follows ? tail.doc : parseDoc(batch.checkpoint!);
    const first = this.next(projectId);
    const last = first + edits.length - 1;
    const changes = applyEdits(doc, edits, first);
    const whole = edits.some(edit => edit.source === "whole");
    const checkpoint = !follows || tail.steps >= 512 || whole;
    const gap = !!batch.gap || (!follows && (!!batch.previous || !!tail));
    // Keep a bounded replay window even during a long uninterrupted burst.
    if (checkpoint && first > 1) this.publish(projectId);
    this.db.exec("SAVEPOINT writing_input");
    try {
      this.db.prepare(`INSERT INTO writing_batches
        (project_id, document_id, session_id, batch_id, first_seq, last_seq, at, source, checkpoint, edits, gap)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(projectId, documentId, sessionId, batchId, first, last, edits[0].at, whole ? "whole" : "editor",
          checkpoint ? JSON.stringify(doc.toJSON()) : null, JSON.stringify(edits), Number(gap));
      this.db.prepare(`INSERT OR IGNORE INTO writing_sessions(project_id, session_id, document_id, started)
        VALUES (?, ?, ?, ?)`).run(projectId, sessionId, documentId, edits[0].at);
      this.db.exec("RELEASE writing_input");
    } catch (error) {
      this.db.exec("ROLLBACK TO writing_input; RELEASE writing_input");
      throw error;
    }
    this.tails.set(documentId, { sessionId, batchId, doc: changes.at(-1)!.after, steps: (checkpoint ? 0 : tail.steps) + edits.length });
    return true;
  }

  private replay(projectId: string, documentId: string, first: number, last: number) {
    const start = this.db.prepare(`SELECT first_seq FROM writing_batches
      WHERE project_id=? AND document_id=? AND first_seq<=? AND checkpoint IS NOT NULL ORDER BY first_seq DESC LIMIT 1`)
      .get(projectId, documentId, first)?.first_seq;
    if (!start) throw new Error("缺少创作记录底稿。");
    const rows = this.db.prepare(`SELECT * FROM writing_batches WHERE project_id=? AND document_id=?
      AND first_seq BETWEEN ? AND ? ORDER BY first_seq`).all(projectId, documentId, start, last) as Row[];
    let doc = parseDoc(rows[0].checkpoint!);
    const result: Change[] = [];
    for (const row of rows) {
      if (row.checkpoint) doc = parseDoc(row.checkpoint);
      const changes = applyEdits(doc, JSON.parse(row.edits), row.first_seq);
      doc = changes.at(-1)?.after ?? doc;
      for (const change of changes) if (change.seq >= first && change.seq <= last) result.push(change);
    }
    return result;
  }

  private summarize(projectId: string, row: Row, last: number) {
    const { session_id: sessionId, document_id: documentId } = row;
    const changes = this.replay(projectId, documentId, row.first_seq, last);
    const start = fingerprint(changes[0].before.toJSON());
    const final = fingerprint(changes.at(-1)!.after.toJSON());
    const saved = this.db.prepare(`SELECT summary FROM writing_sessions WHERE project_id=? AND document_id=? AND session_id=?`)
      .get(projectId, documentId, sessionId)?.summary;
    const prior = this.db.prepare(`SELECT summary,interrupted FROM writing_sessions
      WHERE project_id=? AND document_id=? AND summary IS NOT NULL ORDER BY rowid DESC LIMIT 1`)
      .get(projectId, documentId);
    const previous: SessionSummary | undefined = prior?.summary ? JSON.parse(String(prior.summary)) : undefined;
    const summary: SessionSummary = saved ? JSON.parse(String(saved)) : {
      start, final, changed: false, groups: 0, rewrites: 0, added: 0, removed: 0,
      anchors: previous?.anchors ?? [], gap: false
    };
    const gap = !!row.gap || !!prior?.interrupted || (saved ? summary.final !== start : !!previous && previous.final !== start);
    if (gap || row.source === "whole") summary.anchors = [];
    summary.gap ||= gap;
    summary.final = final;
    summary.changed = summary.start !== final;
    if (row.source === "editor") {
      const groups = groupChanges(changes, documentId, sessionId, summary.anchors);
      const insert = this.db.prepare("INSERT INTO writing_groups(project_id,document_id,seq,summary,strokes) VALUES (?,?,?,?,?)");
      for (const group of groups) {
        const item = group.summary;
        const previousSeq = Number(item.previous?.slice(1));
        let combined;
        if (previousSeq > 0 && item.source !== "format") {
          const priorGroup = this.db.prepare("SELECT summary, strokes FROM writing_groups WHERE project_id=? AND document_id=? AND seq=?")
            .get(projectId, documentId, previousSeq);
          const related: HistoryGroup | undefined = priorGroup && JSON.parse(String(priorGroup.summary));
          if (related?.sessionId === sessionId) item.attempt = related.attempt ?? related.id;
          if (priorGroup && related?.sessionId === sessionId && previousSeq > (this.frozen.get(projectId) ?? 0)) {
            const start = (JSON.parse(String(priorGroup.strokes)) as Stroke[])[0].first;
            // Re-align partial replacements against the original span. Never fold a
            // different location into the chain, or reprocess a long typing checkpoint.
            if (last - start < 512) {
              const history = this.replay(projectId, documentId, start, last);
              combined = groupChanges(history, documentId, sessionId, []).find(candidate =>
                candidate.summary.seq === start && candidate.strokes.at(-1)?.last === group.strokes.at(-1)?.last);
            }
          }
        }
        if (combined) {
          this.db.prepare("UPDATE writing_groups SET summary=json_set(summary,'$.superseded',?) WHERE project_id=? AND seq=?")
            .run(item.seq, projectId, previousSeq);
        }
        const visible = combined ? { ...combined.summary, id: item.id, seq: item.seq, previous: item.previous, attempt:item.attempt } : item;
        insert.run(projectId, documentId, item.seq, JSON.stringify(visible), JSON.stringify(combined?.strokes ?? group.strokes));
        if (!combined) summary.groups++;
        summary.rewrites += item.children - (combined ? 0 : 1);
        summary.added += item.added;
        summary.removed += item.removed;
      }
      summary.anchors = summary.anchors.slice(-64);
    }
    this.db.prepare("UPDATE writing_sessions SET summary=? WHERE project_id=? AND document_id=? AND session_id=?")
      .run(JSON.stringify(summary), projectId, documentId, sessionId);
  }

  seal(projectId: string): number {
    const upper = this.publish(projectId);
    this.frozen.set(projectId, upper);
    return upper;
  }

  private publish(projectId: string): number {
    const rows = this.db.prepare(`SELECT document_id, session_id, first_seq, last_seq, gap, source FROM writing_batches
      WHERE project_id=? AND sealed=0 ORDER BY first_seq`).all(projectId) as Row[];
    if (rows.length) {
      this.db.exec("SAVEPOINT writing_seal");
      try {
        const pending = new Map<string, { row: Row; last: number }>();
        for (const row of rows) {
          const current = pending.get(row.document_id);
          if (current && current.row.session_id === row.session_id && row.source === current.row.source && !row.gap) {
            current.last = row.last_seq;
          } else {
            if (current) this.summarize(projectId, current.row, current.last);
            pending.set(row.document_id, { row, last: row.last_seq });
          }
        }
        for (const { row, last } of pending.values()) this.summarize(projectId, row, last);
        this.db.prepare("UPDATE writing_batches SET sealed=1 WHERE project_id=? AND sealed=0").run(projectId);
        this.db.exec("RELEASE writing_seal");
      } catch (error) {
        this.db.exec("ROLLBACK TO writing_seal; RELEASE writing_seal");
        throw error;
      }
    }
    return Number(this.db.prepare("SELECT MAX(seq) AS seq FROM writing_groups WHERE project_id=?").get(projectId)?.seq ?? 0);
  }

  // Group coordinates describe the original edit. Only the tracked, verified anchor
  // can be compared with a paragraph in today's manuscript.
  paragraphAnchors(projectId: string, document: Document) {
    const result = new Map<string, number[]>();
    const row = this.db.prepare(`SELECT summary,interrupted FROM writing_sessions
      WHERE project_id=? AND document_id=? ORDER BY rowid DESC LIMIT 1`).get(projectId, document.id);
    if (!row?.summary || row.interrupted) return result;
    const summary: SessionSummary = JSON.parse(String(row.summary));
    const doc = parseDoc(JSON.stringify(document.content.value));
    if (summary.final !== fingerprint(doc.toJSON())) return result;
    const anchors = summary.anchors.filter(a => a.from < a.to && a.to <= doc.content.size &&
      fingerprint(doc.slice(a.from,a.to).toJSON()) === a.hash);
    let number = 0;
    doc.descendants((node, pos) => {
      if (!isNumberedManuscriptParagraph(node.type.name, node.textContent)) return;
      number++;
      for (const a of anchors) if (a.from < pos + node.nodeSize - 1 && a.to > pos + 1) {
        const hits = result.get(a.id) ?? [];
        hits.push(number);
        result.set(a.id, hits);
      }
    });
    return result;
  }

  list(projectId: string, after: number, through: number, limit = 20): { items: HistoryGroup[]; next?: number } {
    const size = Math.min(50, Math.max(1, Math.floor(limit)));
    const rows = this.db.prepare(`SELECT json_remove(g.summary,'$.superseded') AS summary FROM writing_groups g JOIN documents d ON d.id=g.document_id
      JOIN projects p ON p.id=g.project_id WHERE g.project_id=? AND d.project_id=p.id AND d.deleted_at IS NULL
      AND p.deleted_at IS NULL AND g.seq>? AND g.seq<=?
      AND COALESCE(json_extract(g.summary,'$.superseded'), ?+1)>?
      ORDER BY g.seq LIMIT ?`).all(projectId, after, through, through, through, size + 1);
    const items: HistoryGroup[] = rows.slice(0, size).map(row => JSON.parse(String(row.summary)));
    return { items, next: rows.length > size ? items.at(-1)!.seq : undefined };
  }

  expand(projectId: string, through: number, id: string, offset = 0): { items: HistoryItem[]; next?: number } {
    const match = /^H([1-9]\d{0,14})(?:\.([1-9]\d{0,5}))?$/.exec(id);
    if (!match || Number(match[1]) > through || !Number.isSafeInteger(offset) || offset < 0) return { items: [] };
    const row = this.db.prepare(`SELECT g.document_id,g.strokes FROM writing_groups g
      JOIN projects p ON p.id=g.project_id JOIN documents d ON d.id=g.document_id
      WHERE g.project_id=? AND d.project_id=p.id AND p.deleted_at IS NULL AND d.deleted_at IS NULL AND g.seq=?`)
      .get(projectId, Number(match[1]));
    if (!row) return { items: [] };
    const strokes: Stroke[] = JSON.parse(String(row.strokes));
    const stroke = match[2] ? strokes[Number(match[2]) - 1] : undefined;
    if (match[2] && !stroke) return { items: [] };
    const size = stroke ? stroke.last - stroke.first + 1 : strokes.length;
    if (offset >= size) return { items: [] };
    const end = Math.min(size, offset + 8);
    const first = stroke ? stroke.first + offset : strokes[offset].first;
    const last = stroke ? stroke.first + end - 1 : strokes[end - 1].last;
    const changes = this.replay(projectId, String(row.document_id), first, last);
    const bySeq = new Map(changes.map(change => [change.seq, change]));
    const items = stroke ? changes.map((change, index) => describe(id + "." + (offset + index + 1), change))
      : strokes.slice(offset, end).map((span, index) => describe(id + "." + (offset + index + 1),
        bySeq.get(span.first)!, bySeq.get(span.last)!, span));
    return { items, next: end < size ? end : undefined };
  }
}
