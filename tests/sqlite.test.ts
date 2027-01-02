import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/storage/SqliteStore";
import { DocumentService } from "../src/app/documentService";
import { emptyDocumentContent } from "../src/domain/document";
import { migrations } from "../src/storage/migrations";

const paths: string[] = [];

afterEach(() => {
  for (const path of paths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("SqliteStore", () => {
  it.each([19,20,21,22,23,24,25,26])("refuses incompatible V%i without writing a migration", version => {
    const folder = mkdtempSync(join(tmpdir(),"hobbes-incompatible-"));
    paths.push(folder);
    const path = join(folder,"project.sqlite");
    const database = new DatabaseSync(path);
    database.exec(`PRAGMA user_version = ${version}`);
    database.close();
    expect(() => new SqliteStore(path)).toThrow("试验版");
    const check = new DatabaseSync(path,{readOnly:true});
    expect(check.prepare("PRAGMA user_version").get()?.user_version).toBe(version);
    expect(check.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("delete");
    check.close();
  });

  it("backs up V18 before creating V24 and leaves a usable prior schema",() => {
    const folder = mkdtempSync(join(tmpdir(),"hobbes-v18-"));
    paths.push(folder);
    const path = join(folder,"project.sqlite");
    const database = new DatabaseSync(path);
    for (const step of migrations.filter(m=>m.version<=18)) database.exec(step.sql);
    database.exec("PRAGMA user_version = 18");
    database.close();
    const store = new SqliteStore(path);
    expect(store.db.prepare("PRAGMA user_version").get()?.user_version).toBe(26);
    store.close();
    const backup = new DatabaseSync(path+".pre-v24.sqlite",{readOnly:true});
    expect(backup.prepare("PRAGMA user_version").get()?.user_version).toBe(18);
    expect(backup.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    backup.close();
  });
  it("keeps a newly migrated production database empty", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-empty-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path);

    expect(store.listProjects()).toEqual([]);
    expect(() => store.openProject()).toThrow("Project not found");
    store.close();

    const database = new DatabaseSync(path);
    expect(database.prepare("PRAGMA user_version").get()).toEqual({ user_version: 26 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM device_preferences").get()).toEqual({ count: 1 });
    database.close();
  });

  it("uses the novel title on older projects with a different local name", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-name-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const first = new SqliteStore(path);
    const { project: { id } } = first.createProject({ template: "single", projectTitle: "远山" });
    first.close();
    const db = new DatabaseSync(path);
    db.prepare("UPDATE projects SET title = '未命名项目' WHERE id = ?").run(id);
    db.close();

    const store = new SqliteStore(path);
    expect(store.listProjects()[0].projectTitle).toBe("远山");
    expect(store.getProject(id).project.title).toBe("远山");
    store.trashProject(id);
    expect(store.listTrashedProjects()[0].projectTitle).toBe("远山");
    store.restoreProject(id);
    store.renameProject(id, "远山来信");
    store.close();

    const reopened = new SqliteStore(path);
    expect(reopened.listProjects()[0].projectTitle).toBe("远山来信");
    expect(reopened.getProject(id).storyInfo.title).toBe("远山来信");
    reopened.close();
  });

  it("creates both templates and persists device preferences without changing manuscript revisions", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-create-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path);
    const single = store.createProject({ template: "single", projectTitle: "Single" });
    const chapters = store.createProject({ template: "chapters", projectTitle: "Chapters" });
    const revision = single.documents[0].revision;

    store.setLastOpenedProjectId(chapters.project.id);
    expect(store.updateEditorPreferences({ font: "system", fontSize: "large", lineHeight: "loose", width: "wide" }))
      .toEqual({ font: "system", fontSize: "large", lineHeight: "loose", width: "wide" });
    store.close();

    const reopened = new SqliteStore(path);
    expect(reopened.getLastOpenedProjectId()).toBe(chapters.project.id);
    expect(reopened.getEditorPreferences()).toEqual({ font: "system", fontSize: "large", lineHeight: "loose", width: "wide" });
    expect(reopened.getProject(single.project.id).documents).toEqual([
      expect.objectContaining({ title: "", revision, content: emptyDocumentContent() })
    ]);
    expect(reopened.getProject(single.project.id).project.manuscriptMode).toBe("single");
    expect(reopened.getProject(chapters.project.id).project.manuscriptMode).toBe("chapters");
    reopened.close();
  });

  it("migrates, saves a document, and reopens the same project", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const first = new SqliteStore(path, { seed: true });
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
    expect(second.deleteAnnotation(opened.project.id, tag.id)).toBe(true);
    expect(second.listAnnotations(document.id)).toEqual([]);
    expect(second.deleteAnnotation(opened.project.id, tag.id)).toBe(false);
    second.close();
  });

  it("rolls back the manuscript if a project update fails, even with a conflict-like error", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-rollback-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path, { seed: true });
    const database = new DatabaseSync(path);
    try {
      const document = store.openProject().documents[0];
      const service = new DocumentService(store);
      const content = { schemaVersion: 1 as const, value: { type: "doc", content: [] } };
      database.exec(`CREATE TRIGGER reject_update BEFORE UPDATE ON projects
        BEGIN SELECT RAISE(ABORT, 'metadata revision conflict'); END;`);

      expect(() => service.save(document.id, content, document.revision)).toThrow("metadata revision conflict");
      expect(store.getDocument(document.id)).toEqual(document);
      expect(store.getDocumentRecovery(document.id)).toBeNull();

      database.exec("DROP TRIGGER reject_update");
      expect(service.save(document.id, content, document.revision)).toMatchObject({
        status: "saved", document: { content, revision: document.revision + 1 }
      });
    } finally {
      database.close();
      store.close();
    }
  });

  it("rejects a stale revision instead of overwriting newer manuscript content", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const store = new SqliteStore(join(folder, "project.sqlite"), { seed: true });
    const document = store.openProject().documents[0];
    const newer = { schemaVersion: 1 as const, value: { type: "doc", content: [] } };
    const stale = { schemaVersion: 1 as const, value: { type: "doc", content: [{ type: "text", text: "旧正文" }] } };

    const saved = store.saveDocument(document.id, newer, document.revision);

    expect(() => store.saveDocument(document.id, stale, document.revision)).toThrow("revision conflict");
    const service = new DocumentService(store);
    expect(service.save(document.id, newer, document.revision)).toEqual({ status: "saved", document: saved });
    expect(service.save(document.id, stale, document.revision)).toMatchObject({
      status: "recovered", document: saved, recovery: { content: stale }
    });
    expect(store.getDocument(document.id)).toMatchObject({ revision: saved.revision, content: newer });
    store.close();
  });

  it("does not allow AI guesses in the persistent annotation table", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path, { seed: true });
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

    const store = new SqliteStore(path, { seed: true });

    expect(store.listAnnotations("d")).toEqual([
      expect.objectContaining({ id: "author", kind: "author-note", text: "keep" })
    ]);
    store.close();
  });

  it("persists document Memory and invocation records without content", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-test-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path, { seed: true });
    const opened = store.openProject();
    const document = opened.documents[0];
    const index = opened.memory.files.find((file) => file.path === "MEMORY.md")!;
    store.commitMemoryChanges({
      projectId: opened.project.id,
      invocationId: "memory-invocation",
      mode: "interactive",
      expectedGeneration: opened.memory.generation,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: index.revision, content: "# Project Memory\n\n- [Ending](ending.md)\n" },
        { operation: "create", path: "ending.md", content: "# Ending\n\n最后一节才揭示璇的结局。\n" }
      ]
    });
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
    expect(reopened.openProject().memory.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "ending.md", content: expect.stringContaining("最后一节") })
    ]));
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

  it("upgrades a V6 database without changing manuscript or anchor data", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-v7-migration-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const database = new DatabaseSync(path);
    migrateThrough(database, 6);
    const contentJson = JSON.stringify({
      schemaVersion: 1,
      value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "  原文🌊  " }] }] }
    });
    const anchorJson = JSON.stringify({ documentId: "doc-b", revision: 9, from: 2, to: 5, quote: "原文" });
    database.prepare("INSERT INTO projects (id, title, created_at) VALUES (?, ?, ?)")
      .run("project-a", "Local A", "2026-08-01T00:00:00.000Z");
    database.prepare("INSERT INTO projects (id, title, created_at) VALUES (?, ?, ?)")
      .run("project-b", "Local B", "2026-08-02T00:00:00.000Z");
    const insertDocument = database.prepare(
      `INSERT INTO documents
       (id, project_id, kind, title, order_index, content_json, revision, updated_at)
       VALUES (?, ?, 'chapter', ?, ?, ?, ?, ?)`
    );
    insertDocument.run("doc-b", "project-a", "B", 4, contentJson, 9, "2026-08-03T00:00:00.000Z");
    insertDocument.run("doc-a", "project-a", "A", 4, JSON.stringify(emptyDocumentContent()), 3, "2026-08-02T00:00:00.000Z");
    insertDocument.run("other-doc", "project-b", "Other", 0, JSON.stringify(emptyDocumentContent()), 2, "2026-08-04T00:00:00.000Z");
    database.prepare(
      `INSERT INTO annotations
       (id, project_id, document_id, kind, text, anchor_json, created_at)
       VALUES ('annotation', 'project-a', 'doc-b', 'author-note', 'keep', ?, '2026-08-03T00:00:00.000Z')`
    ).run(anchorJson);
    database.prepare("INSERT INTO project_memory_state (project_id, generation) VALUES ('project-a', 7)").run();
    database.close();

    const store = new SqliteStore(path);
    const projectA = store.getProject("project-a");

    expect(projectA.project).toMatchObject({ manuscriptMode: "chapters", structureRevision: 1 });
    expect(projectA.storyInfo).toMatchObject({ title: "", description: "", revision: 1 });
    expect(projectA.documents.map((document) => [document.id, document.order])).toEqual([["doc-a", 0], ["doc-b", 1]]);
    expect(store.getProject("project-b").documents.map((document) => document.id)).toEqual(["other-doc"]);
    expect(store.listProjects().map((project) => project.id)).toEqual(["project-b", "project-a"]);
    store.close();

    const migrated = new DatabaseSync(path);
    expect(migrated.prepare("SELECT content_json, revision FROM documents WHERE id = 'doc-b'").get())
      .toEqual({ content_json: contentJson, revision: 9 });
    expect(migrated.prepare("SELECT anchor_json FROM annotations WHERE id = 'annotation'").get())
      .toEqual({ anchor_json: anchorJson });
    expect(migrated.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrated.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
    migrated.close();

    const backups = readdirSync(folder).filter((name) => name.includes("pre-v7"));
    expect(backups).toHaveLength(1);
    const backup = new DatabaseSync(join(folder, backups[0]), { readOnly: true });
    expect(backup.prepare("PRAGMA user_version").get()).toEqual({ user_version: 6 });
    expect(backup.prepare("SELECT content_json FROM documents WHERE id = 'doc-b'").get()).toEqual({ content_json: contentJson });
    backup.close();
  });

  it("rolls back V7 when integrity validation fails and leaves the V6 database reopenable", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-v7-rollback-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const database = new DatabaseSync(path);
    migrateThrough(database, 6);
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare(
      `INSERT INTO documents
       (id, project_id, kind, title, order_index, content_json, revision, updated_at)
       VALUES ('orphan', 'missing', 'chapter', '', 0, ?, 1, 'now')`
    ).run(JSON.stringify(emptyDocumentContent()));
    database.close();

    expect(() => new SqliteStore(path)).toThrow("foreign_key_check");

    const reopened = new DatabaseSync(path);
    expect(reopened.prepare("PRAGMA user_version").get()).toEqual({ user_version: 6 });
    expect(reopened.prepare("PRAGMA table_info(projects)").all())
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ name: "manuscript_mode" })]));
    expect(reopened.prepare("SELECT id FROM documents").get()).toEqual({ id: "orphan" });
    reopened.close();
    expect(readdirSync(folder).some((name) => name.includes("pre-v7"))).toBe(true);
  });

  it("upgrades V7 to V8 without changing manuscript or annotation data", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-v8-migration-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const database = new DatabaseSync(path);
    migrateThrough(database, 7);
    const contentJson = JSON.stringify({ schemaVersion: 1, value: { type: "doc", content: [{ type: "text", text: "原文" }] } });
    const anchorJson = JSON.stringify({ documentId: "document", revision: 5, from: 0, to: 2, quote: "原文" });
    database.prepare(
      `INSERT INTO projects (id, title, manuscript_mode, structure_revision, created_at, updated_at)
       VALUES ('project', 'P', 'chapters', 1, 'now', 'now')`
    ).run();
    database.prepare(
      "INSERT INTO project_story_info (project_id, title, description, revision, updated_at) VALUES ('project', '', '', 1, 'now')"
    ).run();
    database.prepare("INSERT INTO project_memory_state (project_id, generation) VALUES ('project', 0)").run();
    database.prepare(
      `INSERT INTO documents (id, project_id, kind, title, order_index, content_json, revision, updated_at)
       VALUES ('document', 'project', 'chapter', 'D', 0, ?, 5, 'now')`
    ).run(contentJson);
    database.prepare(
      `INSERT INTO annotations (id, project_id, document_id, kind, text, anchor_json, created_at)
       VALUES ('annotation', 'project', 'document', 'author-note', '标签', ?, 'now')`
    ).run(anchorJson);
    database.close();

    const store = new SqliteStore(path);
    expect(store.getProject("project").documents[0]).toMatchObject({ id: "document", revision: 5 });
    expect(store.listAnnotations("document")[0]).toMatchObject({ id: "annotation", text: "标签" });
    store.close();

    const migrated = new DatabaseSync(path);
    expect(migrated.prepare("PRAGMA user_version").get()).toEqual({ user_version: 26 });
    expect(migrated.prepare("SELECT content_json, status, deleted_at FROM documents WHERE id = 'document'").get())
      .toEqual({ content_json: contentJson, status: "active", deleted_at: null });
    expect(migrated.prepare("SELECT anchor_json, status, deleted_at FROM annotations WHERE id = 'annotation'").get())
      .toEqual({ anchor_json: anchorJson, status: "active", deleted_at: null });
    expect(migrated.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrated.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
    migrated.close();

    const backupName = readdirSync(folder).find((name) => name.includes("pre-v8"));
    expect(backupName).toBeTruthy();
    const backup = new DatabaseSync(join(folder, backupName!), { readOnly: true });
    expect(backup.prepare("PRAGMA user_version").get()).toEqual({ user_version: 7 });
    expect(backup.prepare("SELECT content_json FROM documents WHERE id = 'document'").get()).toEqual({ content_json: contentJson });
    backup.close();
  });
});

function migrateThrough(database: DatabaseSync, version: number): void {
  for (const migration of migrations.filter((item) => item.version <= version)) {
    database.exec("BEGIN IMMEDIATE;");
    database.exec(migration.sql);
    database.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, ?)").run(migration.version, "now");
    database.exec(`PRAGMA user_version = ${migration.version}`);
    database.exec("COMMIT;");
  }
}
