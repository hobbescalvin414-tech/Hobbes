import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/storage/SqliteStore";
import { emptyDocumentContent } from "../src/domain/document";
import { migrations } from "../src/storage/migrations";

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
    const saved = first.saveDocument(
      document.id,
      {
        schemaVersion: 1,
        value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "新的正文" }] }] }
      },
      document.revision
    );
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

  it("rejects a stale revision instead of overwriting newer manuscript content", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const store = new SqliteStore(join(folder, "project.sqlite"));
    const document = store.openProject().documents[0];
    const newer = { schemaVersion: 1 as const, value: { type: "doc", content: [] } };
    const stale = { schemaVersion: 1 as const, value: { type: "doc", content: [{ type: "text", text: "旧正文" }] } };

    const saved = store.saveDocument(document.id, newer, document.revision);

    expect(() => store.saveDocument(document.id, stale, document.revision)).toThrow("revision conflict");
    expect(store.getDocument(document.id)).toMatchObject({ revision: saved.revision, content: newer });
    store.close();
  });

  it("does not allow AI guesses in the persistent annotation table", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path);
    const opened = store.openProject();
    store.close();

    const database = new DatabaseSync(path);
    expect(() =>
      database
        .prepare(
          "INSERT INTO annotations (id, project_id, document_id, kind, text, anchor_json, created_at) VALUES (?, ?, ?, 'ai-note', ?, ?, ?)"
        )
        .run("ai-1", opened.project.id, opened.documents[0].id, "猜测", "{}", new Date().toISOString())
    ).toThrow();
    database.close();
  });

  it("migrates legacy AI notes out while preserving author annotations", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const database = new DatabaseSync(path);
    database.exec(migrations[0].sql);
    database.exec("PRAGMA user_version = 1");
    database.prepare("INSERT INTO migrations (version, applied_at) VALUES (1, ?)").run(new Date().toISOString());
    database.prepare("INSERT INTO projects (id, title, created_at) VALUES ('p', 'P', 'now')").run();
    database
      .prepare(
        "INSERT INTO documents (id, project_id, kind, title, order_index, content_json, revision, updated_at) VALUES ('d', 'p', 'chapter', 'D', 0, ?, 1, 'now')"
      )
      .run(JSON.stringify(emptyDocumentContent()));
    const insert = database.prepare(
      "INSERT INTO annotations (id, project_id, document_id, kind, text, anchor_json, created_at) VALUES (?, 'p', 'd', ?, ?, '{}', 'now')"
    );
    insert.run("author", "author-note", "keep");
    insert.run("ai", "ai-note", "remove");
    database.close();

    const store = new SqliteStore(path);

    expect(store.listAnnotations("d")).toEqual([
      expect.objectContaining({ id: "author", kind: "author-note", text: "keep" })
    ]);
    store.close();
  });
});
