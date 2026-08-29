import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/storage/SqliteStore";

const paths: string[] = [];

afterEach(() => {
  for (const path of paths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("SqliteStore", () => {
  it("migrates, saves a document, and reopens the same project", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const first = new SqliteStore(path);
    const opened = first.openProject();
    const document = opened.documents[0];
    const saved = first.saveDocument(document.id, {
      schemaVersion: 1,
      value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "新的正文" }] }] }
    });
    const tag = first.saveTag(opened.project.id, {
      text: "章节标签",
      anchor: { documentId: document.id, revision: saved.revision, from: 0, to: 0, quote: "" }
    });
    first.close();

    const second = new SqliteStore(path);
    const reopened = second.openProject();

    expect(reopened.project.id).toBe(opened.project.id);
    expect(reopened.documents[0].revision).toBe(saved.revision);
    expect(reopened.documents[0].content).toEqual(saved.content);
    expect(reopened.annotations[0]).toMatchObject({ kind: "author-note", text: "章节标签" });
    expect(second.deleteAnnotation(tag.id)).toBe(true);
    expect(second.listAnnotations(document.id)).toEqual([]);
    expect(second.deleteAnnotation(tag.id)).toBe(false);
    second.close();
  });
});
