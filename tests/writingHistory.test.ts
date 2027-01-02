import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import { history, redo, undo } from "@tiptap/pm/history";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WritingCapture, WritingSession, editBetween } from "../src/renderer/src/editor/writing";
import type { WritingBatch, WritingEdit } from "../src/shared/writing";
import { SqliteStore } from "../src/storage/SqliteStore";
import { WritingHistory } from "../src/storage/writingHistory";
import { parseDoc } from "../src/storage/writingGroups";

const sentence = "他非常悲伤";
const versions = ["他很悲伤", "他没有说话", "他低下头，没有说话", sentence];
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  while (cleanups.length) cleanups.pop()!();
});

function setup(paragraphs: string[], path = ":memory:") {
  const store = new SqliteStore(path);
  cleanups.push(() => store.db.isOpen && store.close());
  const doc = parseDoc(JSON.stringify({ type: "doc", content: paragraphs.map(text =>
    ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] })) }));
  const project = store.createProject({ template: "single", projectTitle: "试写", documents: [{
    title: "", content: { schemaVersion: 1, value: doc.toJSON() }
  }] });
  const projectId = project.project.id;
  const documentId = project.documents[0].id;
  const log = new WritingHistory(store.db);
  let state = EditorState.create({ doc, plugins: [history()] });
  let previous: string | undefined;
  let counter = 0;
  let start = doc;
  let edits: WritingEdit[] = [];
  function batch(): WritingBatch {
    const result = { projectId, documentId, sessionId: "session", batchId: String(++counter), previous,
      checkpoint: previous ? undefined : JSON.stringify(start.toJSON()), edits };
    start = state.doc;
    previous = result.batchId;
    edits = [];
    return result;
  }
  function apply(tr: Transaction, source: WritingEdit["source"] = "input") {
    const edit = editBetween(state.doc, tr.doc, source, tr);
    if (edit) edits.push(edit);
    state = state.apply(tr);
  }
  function rewrite(value: string) { apply(state.tr.insertText(value, 1, state.doc.firstChild!.nodeSize - 1)); }
  return { store, projectId, documentId, log, get state() { return state; }, apply, rewrite, batch };
}

describe("writing history", () => {
  it("matches a current H1 anchor to its paragraph only after verifying the document", () => {
    const f = setup([sentence, "窗外"]);
    f.rewrite("他再没说话");
    f.log.append(f.batch());
    f.log.seal(f.projectId);
    const saved = f.store.getDocument(f.documentId)!;
    expect(f.log.paragraphAnchors(f.projectId, saved).size).toBe(0);
    const updated = f.store.saveDocument(f.documentId, { schemaVersion: 1, value: f.state.doc.toJSON() }, 1);
    expect([...f.log.paragraphAnchors(f.projectId, updated)]).toEqual([["H1", [1]]]);
  });

  it.each([false,true])("publishes edits before session end, including partial first replacement %s", async partial => {
    const f = setup([sentence, "窗外"]);
    vi.stubGlobal("window", { hobbes: { recordWriting: async (batch: WritingBatch) => f.log.append(batch) } });
    const session = new WritingSession(f.projectId);
    const capture = new WritingCapture(session, f.documentId);
    let state = f.state;
    const dispatch = (tr: Transaction) => {
      state = state.apply(tr);
      capture.update(tr, state.doc, false);
    };
    for (const value of versions) dispatch(partial && value === versions[0] ? state.tr.insertText("很", 2, 4)
      : state.tr.insertText(value, 1, state.doc.firstChild!.nodeSize - 1));
    const groups = () => f.log.list(f.projectId, 0, 100).items;
    await vi.waitFor(() => expect(groups()).toMatchObject([{ id: "H4", previous: "H3", returns: 1, variants: 4, changed: false }]));
    expect(f.log.expand(f.projectId, 4, "H4").items.map(i=>i.after)).toEqual(versions);
    expect(f.log.list(f.projectId, 0, 2).items.map(i=>i.id)).toEqual(["H2"]);
    expect(JSON.parse(String(f.store.db.prepare("SELECT summary FROM writing_sessions").get()!.summary))).toMatchObject({changed:false,rewrites:3});
    dispatch(state.tr.insertText("。", state.doc.content.size - 1));
    dispatch(state.tr.setSelection(TextSelection.create(state.doc, 1)));
    await vi.waitFor(() => expect(groups()).toHaveLength(2));
    await session.finish();
    expect(groups()).toHaveLength(2);
  });

  it.each([sentence, ""])("remembers the return to a discarded phrasing starting from %j", initial => {
    const f = setup([initial]);
    if (!initial) for (const char of sentence) f.apply(f.state.tr.insertText(char));
    for (const value of versions) {
      f.rewrite(value);
      const batch = f.batch();
      expect(f.log.append(batch)).toBe(true);
      expect(f.log.append(batch)).toBe(true);
    }
    const upper = f.log.seal(f.projectId);
    const groups = f.log.list(f.projectId, 0, upper).items;
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ variants: initial ? 4 : 5, changed: !initial, returns: 1, depth: 2 });
    const steps = f.log.expand(f.projectId, upper, "H1").items;
    expect(steps.map(step => step.after)).toEqual(initial ? versions : [sentence, ...versions]);
    expect(f.log.expand(f.projectId, upper, steps[0].id).items.map(item => item.after))
      .toEqual(initial ? [versions[0]] : [...sentence]);
    const session = f.store.db.prepare("SELECT summary FROM writing_sessions").get()!;
    expect(JSON.parse(String(session.summary)).changed).toBe(!initial);
    expect(parseDoc(JSON.stringify(f.store.getDocument(f.documentId)!.content.value)).textContent).toBe(initial);
  });

  it("separates paragraphs, preserves mapping, strike and emoji, freezes pages and gates trash", () => {
    const f = setup([sentence, "窗外😀"]);
    f.rewrite(versions[0]);
    const pos = f.state.doc.content.size - 1;
    f.apply(f.state.tr.insertText("。", pos));
    f.rewrite(sentence);
    f.log.append(f.batch());
    const first = f.log.seal(f.projectId);
    const page = f.log.list(f.projectId, 0, first, 1);
    expect(page.items[0]).toMatchObject({ children: 2, returns: 1, changed: false });
    expect(f.log.list(f.projectId, page.next!, first).items[0]).toMatchObject({ children: 1, added: 1 });
    f.apply(f.state.tr.addMark(1, 2, f.state.schema.marks.strike.create()));
    f.log.append(f.batch());
    const second = f.log.seal(f.projectId);
    expect(f.log.list(f.projectId, 0, first).items).toHaveLength(2);
    const group = f.log.list(f.projectId, first, second).items[0];
    expect(group.previous).toBe("H1");
    expect(f.log.expand(f.projectId, first, group.id).items).toEqual([]);
    expect(f.log.expand(f.projectId, second, group.id).items[0].after).toBe("<del>他</del>");
    expect(f.log.expand("another", second, group.id).items).toEqual([]);
    f.store.trashProject(f.projectId);
    expect(f.log.expand(f.projectId, second, group.id).items).toEqual([]);
    expect(f.log.list(f.projectId, 0, second).items).toEqual([]);
    f.store.deleteProject(f.projectId);
    expect(f.store.db.prepare("SELECT * FROM writing_batches").all()).toEqual([]);
  });

  it("keeps deletion direction and paragraph breaks separate, counts Unicode code points", () => {
    const f = setup(["灯下😀"]);
    f.apply(f.state.tr.delete(3, 5));
    f.apply(f.state.tr.delete(2, 3));
    f.apply(f.state.tr.insertText("风", 2), "paste");
    f.apply(f.state.tr.split(2));
    f.log.append(f.batch());
    const through = f.log.seal(f.projectId);
    const groups = f.log.list(f.projectId, 0, through).items;
    expect(groups[0]).toMatchObject({ removed: 2, added: 1, children: 2 });
    expect(groups[1].source).toBe("paragraph");
    expect(f.log.expand(f.projectId, through, "H1.1").items.map(x => x.before)).toEqual(["😀", "下"]);
    expect(f.log.expand(f.projectId, through, "H1").items.map(x => x.source)).toEqual(["backspace", "paste"]);
  });

  it("captures a committed IME result only, handles undo/redo and retries an uncertain acknowledgement", async () => {
    const f = setup([""]);
    let attempts = 0;
    vi.stubGlobal("window", { hobbes: { recordWriting: async (batch: WritingBatch) => {
      const ok = f.log.append(batch);
      if (!attempts++) throw new Error("ack lost");
      return ok;
    } } });
    const session = new WritingSession(f.projectId);
    const capture = new WritingCapture(session, f.documentId);
    let state = f.state;
    const dispatch = (tr: Transaction) => {
      state = state.apply(tr);
      capture.update(tr, state.doc, false);
    };
    capture.start();
    dispatch(state.tr.insertText("ta"));
    dispatch(state.tr.insertText("他", 1, 3));
    capture.end();
    capture.commit();
    undo(state, dispatch);
    redo(state, dispatch);
    await session.finish();
    const upper = f.log.seal(f.projectId);
    const steps = f.log.expand(f.projectId, upper, "H1").items;
    expect(steps.map(x => x.source)).toEqual(["composition", "undo", "redo"]);
    expect(steps.map(x => x.after)).toEqual(["他", "", "他"]);
    expect(f.store.db.prepare("SELECT * FROM writing_batches").all()).toHaveLength(1);
    expect(attempts).toBe(3);
  });

  it("does not replay unsaved text to the manuscript after interruption", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-writing-"));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    const path = join(folder, "test.sqlite");
    const f = setup([sentence], path);
    f.rewrite(versions[0]);
    f.log.append(f.batch());
    f.store.close();
    const store = new SqliteStore(path);
    cleanups.push(() => store.close());
    const reopened = new WritingHistory(store.db);
    const through = reopened.seal(f.projectId);
    expect(reopened.expand(f.projectId, through, "H1").items[0].after).toBe(versions[0]);
    expect(store.db.prepare("SELECT interrupted FROM writing_sessions").get()?.interrupted).toBe(1);
    expect(JSON.stringify(store.getDocument(f.documentId)!.content)).toContain(sentence);
  });

  it("rejects mismatched fragments, restarts after a gap and permits saving after history failure", () => {
    const f = setup([sentence]);
    f.rewrite(versions[0]);
    const broken = f.batch();
    broken.edits[0].before = "null";
    expect(() => f.log.append(broken)).toThrow();
    const checkpoint = JSON.stringify(f.state.doc.toJSON());
    f.rewrite(versions[1]);
    const next = f.batch();
    expect(f.log.append(next)).toBe(false);
    expect(f.log.append({ ...next, checkpoint, gap: true })).toBe(true);
    expect(f.log.seal(f.projectId)).toBe(1);
    f.store.db.exec("DROP TABLE writing_batches");
    f.rewrite(sentence);
    expect(() => f.log.append(f.batch())).toThrow();
    expect(f.store.saveDocument(f.documentId, { schemaVersion: 1, value: f.state.doc.toJSON() }, 1).revision).toBe(2);
  });
});

it("measures 10,000 synthetic edits against the same editor and unchanged save path", { timeout: 30000 }, () => {
  function measure(enabled: boolean) {
    const f = setup([""]);
    const input: number[] = [], saves: number[] = [], batches: number[] = [];
    let revision = 1, state = f.state;
    for (let index = 1; index <= 10000; index++) {
      const start = performance.now();
      const tr = state.tr.insertText("风");
      if (enabled) f.apply(tr);
      state = enabled ? f.state : state.apply(tr);
      const value = JSON.parse(JSON.stringify(state.doc.toJSON()));
      input.push(performance.now() - start);
      if (enabled && (index % 64 === 0 || index === 10000)) {
        const batchStart = performance.now();
        f.log.append(f.batch());
        batches.push(performance.now() - batchStart);
      }
      if (index % 250 === 0) {
        const saveStart = performance.now();
        revision = f.store.saveDocument(f.documentId, { schemaVersion: 1, value }, revision).revision;
        saves.push(performance.now() - saveStart);
      }
    }
    const upper = f.log.seal(f.projectId);
    const page = f.log.list(f.projectId, 0, upper);
    const storedBytes = Number(f.store.db.prepare("PRAGMA page_count").get()?.page_count) *
      Number(f.store.db.prepare("PRAGMA page_size").get()?.page_size);
    const p95 = (times: number[]) => Number((times.sort((a, b) => a - b)[Math.floor(times.length * 0.95)] ?? 0).toFixed(4));
    return { inputP95ms: p95(input), saveP95ms: p95(saves), batchP95ms: p95(batches),
      storedBytes, pageBytes: Buffer.byteLength(JSON.stringify(page)), added: page.items.reduce((n, item) => n + item.added, 0) };
  }
  const baseline = measure(false);
  const history = measure(true);
  console.info({ baseline, history });
  expect(history.added).toBe(10000);
  expect(history.storedBytes - baseline.storedBytes).toBeLessThan(5_000_000);
  expect(history.pageBytes).toBeLessThan(10000);
});
