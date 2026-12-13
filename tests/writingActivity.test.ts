import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import type { DocumentContent } from "../src/domain/document";
import { writingScore } from "../src/domain/writingActivity";
import { MemoryStore } from "../src/storage/MemoryStore";
import { SqliteStore } from "../src/storage/SqliteStore";

function draft(text: string, struck = ""): DocumentContent {
  const content = [
    { type: "text", text, marks: [] },
    { type: "text", text: struck, marks: [{ type: "strike" }] }
  ].filter(node => node.text);
  return { schemaVersion: 1, value: { type: "doc", content: [{ type: "paragraph", content }] } };
}

afterEach(() => { vi.useRealTimers(); });

it("counts a newly written and struck word as half a word in total", () => {
  expect(writingScore(draft("春"), draft("春", "雨"))).toBe(0.5);
  expect(writingScore(draft("春雨"), draft("春", "雨"))).toBe(0.5);
  expect(writingScore(draft("春雨"), draft("春"))).toBe(0.5);
  expect(writingScore(draft("春雨"), draft("夏雨"))).toBe(1.5);
  expect(writingScore(draft("春雨"), draft("春雨。Hello!"))).toBe(1);
});

it.each(["memory", "sqlite"])("compares saved drafts to the start of the day across projects (%s)", kind => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 13, 0, 1));
  const store = kind === "memory" ? new MemoryStore([]) : new SqliteStore(":memory:");
  const [first] = store.createProject({ template: "single", projectTitle: "A", documents: [{ title: "", content: draft("春") }] }).documents;
  const [second] = store.createProject({ template: "chapters", projectTitle: "B" }).documents;
  expect(store.writingActivity()).toEqual([]);
  store.saveDocument(first.id, draft("春雨"), 1);
  store.saveDocument(first.id, draft("春", "雨"), 2);
  expect(store.writingActivity()).toEqual([{ day: "2026-12-13", score: 0.5 }]);
  store.saveDocument(first.id, draft("春雨"), 3);
  store.saveDocument(first.id, draft("春", "雨"), 4);
  expect(() => store.saveDocument(second.id, draft("失败"), 0)).toThrow();
  expect(store.writingActivity()).toEqual([{ day: "2026-12-13", score: 0.5 }]);
  store.saveDocument(second.id, draft("两字"), 1);
  expect(store.writingActivity()[0].score).toBe(2.5);
  store.saveDocument(first.id, draft("春"), 5);
  expect(store.writingActivity()[0].score).toBe(2);
  if (store instanceof SqliteStore) store.close();
});

it("keeps the baseline across restarts and retires it before the next day's first save", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 13, 23, 59));
  const folder = mkdtempSync(join(tmpdir(), "hobbes-days-"));
  const path = join(folder, "test.sqlite");
  let store = new SqliteStore(path);
  const [doc] = store.createProject({ template: "single", projectTitle: "" }).documents;
  store.saveDocument(doc.id, draft("春"), 1);
  store.close();
  store = new SqliteStore(path);
  store.saveDocument(doc.id, draft("春雨"), 2);
  vi.setSystemTime(new Date(2026, 11, 14, 0, 1));
  store.saveDocument(doc.id, draft("春", "雨"), 3);
  expect(store.writingActivity()).toEqual([{ day: "2026-12-14", score: 0.5 }, { day: "2026-12-13", score: 2 }]);
  store.close();
  const db = new DatabaseSync(path);
  expect(db.prepare("SELECT baseline FROM writing_activity WHERE day = '2026-12-13'").get()?.baseline).toBeNull();
  db.close();
  rmSync(folder, { recursive: true });
});
