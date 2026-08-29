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

  it("persists project memory, supersession, undo, and invocation records without content", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path);
    const opened = store.openProject();
    const document = opened.documents[0];
    const draft = {
      text: "结尾才揭示",
      anchor: { documentId: document.id, revision: document.revision, from: 1, to: 6, quote: "从这里开始" }
    };
    const saved = store.saveIntentWithMemory(opened.project.id, draft, {
      topicKey: "ending",
      kind: "constraint",
      statement: "最后一节才揭示璇的结局。",
      certainty: "confirmed",
      authorQuote: "最后一节",
      sourceSessionId: "session",
      sourceDocumentId: document.id,
      sourceRevision: document.revision,
      expectedGeneration: 0
    });
    const corrected = store.correctProjectMemory(
      opened.project.id,
      saved.memoryUpdate!.item.id,
      "倒数第二节揭示璇的结局。",
      saved.memory.generation
    );
    const restored = store.undoProjectMemory(opened.project.id, corrected.items[0].id);
    store.recordInvocation({
      id: "invocation-1",
      projectId: opened.project.id,
      taskId: "stuck",
      taskVersion: 2,
      promptVersion: "stuck-v3",
      schemaVersion: "stuck-output-v2",
      provider: "deepseek",
      model: "deepseek-chat",
      loopCalls: 2,
      providerRequests: 3,
      toolNames: ["readSelection", "readProjectMemory"],
      inputTokens: 120,
      outputTokens: 20,
      totalTokens: 140,
      inputRevision: document.revision,
      status: "succeeded",
      trace: [{
        number: 1,
        mode: "explore",
        finishReason: "tool_calls",
        toolCalls: [{ name: "readSelection", outcome: "succeeded" }]
      }],
      startedAt: "2026-08-29T00:00:00.000Z",
      finishedAt: "2026-08-29T00:00:01.000Z"
    });
    store.close();

    const reopened = new SqliteStore(path);
    expect(reopened.openProject().memory.items).toEqual([
      expect.objectContaining({ statement: "最后一节才揭示璇的结局。", status: "active" })
    ]);
    expect(restored.items[0].statement).toBe("最后一节才揭示璇的结局。");
    expect(reopened.listInvocations(opened.project.id)).toEqual([
      expect.objectContaining({
        id: "invocation-1",
        providerRequests: 3,
        loopCalls: 2,
        status: "succeeded",
        toolNames: ["readSelection", "readProjectMemory"],
        trace: [expect.objectContaining({ number: 1, mode: "explore" })]
      })
    ]);
    expect(JSON.stringify(reopened.listInvocations(opened.project.id))).not.toContain("从这里开始");
    expect(JSON.stringify(reopened.listInvocations(opened.project.id))).not.toContain("apiKey");
    reopened.close();
  });

  it("rolls back the author intent when a memory candidate is stale", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const store = new SqliteStore(join(folder, "project.sqlite"));
    const opened = store.openProject();
    const document = opened.documents[0];
    const draft = {
      text: "作者意图",
      anchor: { documentId: document.id, revision: document.revision, from: 1, to: 6, quote: "从这里开始" }
    };
    const candidate = {
      topicKey: "ending",
      kind: "intent" as const,
      statement: "结尾延后。",
      certainty: "confirmed" as const,
      authorQuote: "结尾",
      sourceSessionId: "session",
      sourceDocumentId: document.id,
      sourceRevision: document.revision,
      expectedGeneration: 0
    };
    store.saveIntentWithMemory(opened.project.id, draft, candidate);
    const before = store.listAnnotations(document.id).length;

    expect(() => store.saveIntentWithMemory(opened.project.id, draft, {
      ...candidate,
      statement: "迟到的更新",
      expectedGeneration: 0
    })).toThrow("memory changed");
    expect(store.listAnnotations(document.id)).toHaveLength(before);
    store.close();
  });

  it("keeps memory unchanged when a transactional correction fails", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const store = new SqliteStore(join(folder, "project.sqlite"));
    const opened = store.openProject();
    const before = store.getProjectMemory(opened.project.id);

    expect(() => store.correctProjectMemory(opened.project.id, "missing", "修正", before.generation)).toThrow("not found");
    expect(store.getProjectMemory(opened.project.id)).toEqual(before);
    store.close();
  });

  it("migrates V3 invocation records to the original project and keeps later records isolated", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const database = new DatabaseSync(path);
    for (const migration of migrations.filter((item) => item.version <= 3)) {
      database.exec("BEGIN IMMEDIATE;");
      database.exec(migration.sql);
      database.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, new Date().toISOString());
      database.exec(`PRAGMA user_version = ${migration.version}`);
      database.exec("COMMIT;");
    }
    database.prepare("INSERT INTO projects (id, title, created_at) VALUES (?, ?, ?)")
      .run("first-project", "First", "2026-08-29T00:00:00.000Z");
    database.prepare("INSERT INTO projects (id, title, created_at) VALUES (?, ?, ?)")
      .run("second-project", "Second", "2026-08-29T00:00:01.000Z");
    database.prepare(
      `INSERT INTO invocations (
        id, task_id, task_version, prompt_version, schema_version, provider, model,
        loop_calls, provider_requests, tool_names_json, input_tokens, output_tokens,
        total_tokens, input_revision, status, error_kind, started_at, finished_at
      ) VALUES ('legacy-invocation', 'stuck', 2, 'stuck-v3', 'stuck-output-v2',
        'deepseek', 'deepseek-chat', 1, 1, '[]', 1, 1, 2, 1, 'succeeded', NULL,
        '2026-08-29T00:00:00.000Z', '2026-08-29T00:00:01.000Z')`
    ).run();
    database.close();

    const store = new SqliteStore(path);
    const record = (id: string, projectId: string) => ({
      id,
      projectId,
      taskId: "stuck",
      taskVersion: 2,
      promptVersion: "stuck-v3",
      schemaVersion: "stuck-output-v2",
      provider: "deepseek",
      model: "deepseek-chat",
      loopCalls: 1,
      providerRequests: 1,
      toolNames: [] as string[],
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      status: "succeeded" as const,
      trace: [],
      startedAt: "2026-08-29T00:00:00.000Z",
      finishedAt: "2026-08-29T00:00:01.000Z"
    });
    store.recordInvocation(record("second-invocation", "second-project"));

    expect(store.listInvocations("first-project").map((item) => item.id)).toEqual(["legacy-invocation"]);
    expect(store.listInvocations("second-project").map((item) => item.id)).toEqual(["second-invocation"]);
    expect(() => store.recordInvocation(record("orphan", "missing-project"))).toThrow("FOREIGN KEY");
    store.close();
  });
});
