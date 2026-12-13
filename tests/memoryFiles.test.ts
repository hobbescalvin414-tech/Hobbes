import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectMemoryService } from "../src/app/projectMemory";
import type { Store } from "../src/storage/Store";
import { MemoryStore } from "../src/storage/MemoryStore";
import { SqliteStore } from "../src/storage/SqliteStore";
import { migrations } from "../src/storage/migrations";

const folders: string[] = [];

function groupedLegacyFixture(): string {
  const folder = mkdtempSync(join(tmpdir(), "hobbes-memory-grouped-"));
  folders.push(folder);
  const path = join(folder, "project.sqlite");
  const database = new DatabaseSync(path);
  for (const migration of migrations.filter((item) => item.version <= 8)) {
    database.exec(migration.sql);
    database.prepare("INSERT INTO migrations VALUES (?, 'now')").run(migration.version);
    database.exec(`PRAGMA user_version = ${migration.version}`);
  }
  database.exec(`INSERT INTO projects VALUES ('project', 'P', '2026-01-01', 'chapters', 1, '2026-01-01');
    INSERT INTO project_story_info VALUES ('project', '', '', 1, '2026-01-01');
    INSERT INTO project_memory_state VALUES ('project', 3);`);
  for (let index = 1; index <= 3; index += 1) {
    database.prepare(`INSERT INTO project_memory_items
      (id, project_id, topic_key, kind, statement, certainty, source, status, generation, created_at, updated_at)
      VALUES (?, 'project', ?, 'constraint', ?, 'confirmed', 'author-correction', 'active', ?, '2026-01-01', '2026-01-01')`)
      .run(`item-${index}`, `topic-${index}`, `Legacy observation ${index}`, index);
  }
  database.close();
  new SqliteStore(path).close();
  return path;
}

function retireLegacyItems(path: string, count: number): void {
  const database = new DatabaseSync(path);
  for (let index = 1; index <= count; index += 1) {
    database.prepare("UPDATE project_memory_items SET status = 'superseded', updated_at = '2026-02-01' WHERE id = ?").run(`item-${index}`);
  }
  database.close();
}

describe("shared legacy Memory rollback reconciliation", () => {
  it.each([1, 2, 3])("removes %i retired sections without losing active sections or Agent additions", (count) => {
    const path = groupedLegacyFixture();
    const initial = new SqliteStore(path);
    const directory = initial.getMemoryDirectory("project");
    const file = directory.files.find((item) => item.path === "legacy-memory-0001.md")!;
    const index = directory.files[0];
    initial.commitMemoryChanges({ projectId: "project", mode: "interactive", expectedGeneration: directory.generation, changes: [
      { operation: "update", path: file.path, expectedRevision: file.revision, content: `${file.content}\nAgent addition: keep this.\n` },
      { operation: "update", path: index.path, expectedRevision: index.revision, content: `${index.content}- [Other](other.md)\n` },
      { operation: "create", path: "other.md", content: "Independent observation" }
    ] });
    const unrelated = initial.getMemoryDirectory("project").files.find((item) => item.path === "other.md");
    const root = initial.getMemoryDirectory("project").files[0];
    initial.close();
    retireLegacyItems(path, count);

    const reopened = new SqliteStore(path);
    const next = reopened.getMemoryDirectory("project");
    const retained = next.files.find((item) => item.path === file.path)!;
    for (let item = 1; item <= count; item += 1) expect(retained.content).not.toContain(`Legacy observation ${item}`);
    if (count < 3) expect(retained.content).toContain("Legacy observation 3");
    expect(retained.content).toContain("Agent addition: keep this.");
    expect(next.files[0]).toEqual(root);
    expect(next.files.find((item) => item.path === "other.md")).toEqual(unrelated);
    reopened.close();
    const again = new SqliteStore(path);
    expect(again.getMemoryDirectory("project")).toEqual(next);
    again.close();
  });

  it("deletes only an unchanged imported shell after all its sections retire", () => {
    const path = groupedLegacyFixture();
    retireLegacyItems(path, 3);
    const reopened = new SqliteStore(path);
    expect(reopened.getMemoryDirectory("project").files.map((file) => file.path)).toEqual(["MEMORY.md"]);
    expect(reopened.getMemoryDirectory("project").files[0].content).not.toContain("legacy-memory-0001.md");
    reopened.close();
  });

  it("preserves a retired section that has been rewritten by the Agent", () => {
    const path = groupedLegacyFixture();
    const initial = new SqliteStore(path);
    const directory = initial.getMemoryDirectory("project");
    const file = directory.files[1];
    initial.commitMemoryChanges({ projectId: "project", mode: "interactive", expectedGeneration: directory.generation, changes: [
      { operation: "update", path: file.path, expectedRevision: file.revision, content: file.content.replace("Legacy observation 1", "Agent has revised this understanding") }
    ] });
    const before = initial.getMemoryDirectory("project");
    initial.close();
    retireLegacyItems(path, 1);
    const reopened = new SqliteStore(path);
    expect(reopened.getMemoryDirectory("project")).toEqual(before);
    reopened.close();
  });

  it("rolls back file changes when import bookkeeping fails and safely retries after restart", () => {
    const path = groupedLegacyFixture();
    const initial = new SqliteStore(path);
    const before = initial.getMemoryDirectory("project");
    initial.close();
    retireLegacyItems(path, 2);
    const fault = new DatabaseSync(path);
    fault.exec(`CREATE TRIGGER fail_legacy_cleanup BEFORE DELETE ON project_memory_legacy_imports
      BEGIN SELECT RAISE(ABORT, 'Synthetic legacy cleanup failure'); END;`);
    fault.close();
    expect(() => new SqliteStore(path)).toThrow("Synthetic legacy cleanup failure");
    const inspect = new DatabaseSync(path);
    expect(inspect.prepare("SELECT content, revision FROM project_memory_files WHERE project_id = 'project' AND path = 'legacy-memory-0001.md'").get())
      .toEqual({ content: before.files[1].content, revision: before.files[1].revision });
    expect(inspect.prepare("SELECT COUNT(*) AS count FROM project_memory_legacy_imports").get()).toEqual({ count: 3 });
    inspect.exec("DROP TRIGGER fail_legacy_cleanup");
    inspect.close();
    const reopened = new SqliteStore(path);
    const text = reopened.getMemoryDirectory("project").files[1].content;
    expect(text).not.toContain("Legacy observation 1");
    expect(text).not.toContain("Legacy observation 2");
    expect(text).toContain("Legacy observation 3");
    reopened.close();
  });
});

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const stores: Array<{ name: string; create(): { store: Store; projectId: string } }> = [
  {
    name: "memory",
    create: () => {
      const store = new MemoryStore();
      return { store, projectId: store.openProject().project.id };
    }
  },
  {
    name: "sqlite",
    create: () => {
      const folder = mkdtempSync(join(tmpdir(), "hobbes-memory-files-"));
      folders.push(folder);
      const store = new SqliteStore(join(folder, "project.sqlite"), { seed: true });
      return { store, projectId: store.openProject().project.id };
    }
  }
];

describe.each(stores)("$name Memory files", ({ create }) => {
  it("initializes the reserved root document", () => {
    const { store, projectId } = create();
    expect(store.getMemoryDirectory(projectId)).toMatchObject({
      generation: 1,
      files: [{ path: "MEMORY.md", content: "# 项目 Memory\n", revision: 1 }]
    });
    store.close();
  });

  it("allows unrelated existing files to commit without sharing a directory lock", () => {
    const { store, projectId } = create();
    const base = store.getMemoryDirectory(projectId);
    expect(store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: base.generation,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: base.files[0].revision, content: "# Project Memory\n\n- plot\n- style\n" },
        { operation: "create", path: "plot.md", content: "plot" },
        { operation: "create", path: "style.md", content: "style" }
      ]
    }).status).toBe("committed");
    const created = store.getMemoryDirectory(projectId);
    const plot = created.files.find((file) => file.path === "plot.md")!;
    const style = created.files.find((file) => file.path === "style.md")!;

    expect(store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: created.generation,
      changes: [{ operation: "update", path: plot.path, expectedRevision: plot.revision, content: "plot 2" }]
    }).status).toBe("committed");
    expect(store.commitMemoryChanges({
      projectId,
      mode: "cruising",
      expectedGeneration: created.generation,
      changes: [{ operation: "update", path: style.path, expectedRevision: style.revision, content: "style 2" }]
    }).status).toBe("committed");
    expect(store.getMemoryDirectory(projectId).files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "plot.md", content: "plot 2", revision: 2 }),
      expect.objectContaining({ path: "style.md", content: "style 2", revision: 2 })
    ]));
    store.close();
  });

  it("conflicts on the same file and leaves the whole change set untouched", () => {
    const { store, projectId } = create();
    const root = store.getMemoryDirectory(projectId).files[0];
    expect(store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: 1,
      changes: [{ operation: "update", path: root.path, expectedRevision: root.revision, content: "new root" }]
    }).status).toBe("committed");

    const conflict = store.commitMemoryChanges({
      projectId,
      mode: "cruising",
      expectedGeneration: 1,
      changes: [
        { operation: "update", path: root.path, expectedRevision: root.revision, content: "stale root" },
        { operation: "create", path: "plot.md", content: "must not persist" }
      ]
    });
    expect(conflict).toMatchObject({ status: "conflict", files: expect.arrayContaining([expect.objectContaining({ path: "MEMORY.md" })]) });
    expect(store.getMemoryDirectory(projectId).files.some((file) => file.path === "plot.md")).toBe(false);
    store.close();
  });

  it("checks generation for file-set changes and preserves revisions across recreation", () => {
    const { store, projectId } = create();
    let root = store.getMemoryDirectory(projectId).files[0];
    expect(store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: 1,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n\n- plot\n" },
        { operation: "create", path: "plot.md", content: "one" }
      ]
    })).toMatchObject({ status: "committed", generation: 2 });
    let current = store.getMemoryDirectory(projectId);
    const plot = current.files.find((file) => file.path === "plot.md")!;
    root = current.files.find((file) => file.path === "MEMORY.md")!;
    expect(store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: 1,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n" },
        { operation: "delete", path: "plot.md", expectedRevision: plot.revision }
      ]
    })).toMatchObject({ status: "conflict", files: expect.arrayContaining([expect.objectContaining({ reason: "directory-changed" })]) });
    expect(store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: 2,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n" },
        { operation: "delete", path: "plot.md", expectedRevision: plot.revision }
      ]
    })).toMatchObject({ status: "committed", generation: 3 });
    current = store.getMemoryDirectory(projectId);
    root = current.files.find((file) => file.path === "MEMORY.md")!;
    expect(store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: 3,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n\n- plot\n" },
        { operation: "create", path: "plot.md", content: "two" }
      ]
    })).toMatchObject({ status: "committed", generation: 4 });
    expect(store.getMemoryDirectory(projectId).files.find((file) => file.path === "plot.md")).toMatchObject({ content: "two", revision: 3 });
    store.close();
  });

  it("supports rename as one atomic create-plus-delete change set", () => {
    const { store, projectId } = create();
    let directory = store.getMemoryDirectory(projectId);
    let root = directory.files[0];
    store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: directory.generation,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n\n- old\n" },
        { operation: "create", path: "old-topic.md", content: "remembered" }
      ]
    });
    directory = store.getMemoryDirectory(projectId);
    root = directory.files.find((file) => file.path === "MEMORY.md")!;
    const old = directory.files.find((file) => file.path === "old-topic.md")!;

    expect(store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: directory.generation,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n\n- new\n" },
        { operation: "create", path: "new-topic.md", content: old.content },
        { operation: "delete", path: old.path, expectedRevision: old.revision }
      ]
    })).toMatchObject({ status: "committed", generation: directory.generation + 1 });
    expect(store.getMemoryDirectory(projectId).files.map((file) => file.path)).toEqual(["MEMORY.md", "new-topic.md"]);
    store.close();
  });

  it("rejects deleting or disguising the root document", () => {
    const { store, projectId } = create();
    expect(() => store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: 1,
      changes: [{ operation: "delete", path: "MEMORY.md", expectedRevision: 1 }]
    })).toThrow("不得删除 MEMORY.md");
    expect(() => store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: 1,
      changes: [{ operation: "create", path: "../MEMORY.md", content: "escape" }]
    })).toThrow("Memory 路径");
    expect(() => store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: 1,
      changes: [{ operation: "create", path: "plot.md", content: "unindexed" }]
    })).toThrow("必须在同一个变更集中更新 MEMORY.md");
    store.close();
  });

  it("derives bounded listing metadata from optional Markdown frontmatter", () => {
    const { store, projectId } = create();
    const root = store.getMemoryDirectory(projectId).files[0];
    store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: 1,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n\n- characters\n" },
        {
          operation: "create",
          path: "characters.md",
          content: "---\nname: 角色\ndescription: 核心人物关系\ntype: character\n---\n\n# Characters\n"
        }
      ]
    });
    expect(store.getMemoryDirectory(projectId).files.find((file) => file.path === "characters.md")).toMatchObject({
      name: "角色",
      description: "核心人物关系",
      type: "character"
    });
    store.close();
  });

  it("enforces directory limits at the Store boundary without partial writes", () => {
    const { store, projectId } = create();
    const before = store.getMemoryDirectory(projectId);
    const root = before.files[0];

    expect(() => store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: before.generation,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n\n- oversized\n" },
        { operation: "create", path: "oversized.md", content: "x".repeat(128 * 1024 + 1) }
      ]
    })).toThrow("大小限制");
    expect(store.getMemoryDirectory(projectId)).toEqual(before);
    store.close();
  });
});

describe("V9 Memory migration", () => {
  it("enforces the reserved root document in SQLite itself", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-memory-root-"));
    folders.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path, { seed: true });
    const projectId = store.openProject().project.id;
    store.close();
    const database = new DatabaseSync(path);

    expect(() => database.prepare(
      "UPDATE project_memory_files SET path = 'renamed.md' WHERE project_id = ? AND path = 'MEMORY.md'"
    ).run(projectId)).toThrow("cannot be renamed");
    expect(() => database.prepare(
      "DELETE FROM project_memory_files WHERE project_id = ? AND path = 'MEMORY.md'"
    ).run(projectId)).toThrow("不得删除 MEMORY.md");
    database.close();
  });

  it("removes deleted Memory content from SQLite tombstones and change records", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-memory-clear-content-"));
    folders.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path, { seed: true });
    const projectId = store.openProject().project.id;
    let directory = store.getMemoryDirectory(projectId);
    let root = directory.files[0];
    store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: directory.generation,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n\n- secret\n" },
        { operation: "create", path: "secret.md", content: "sensitive remembered text" }
      ]
    });
    directory = store.getMemoryDirectory(projectId);
    root = directory.files.find((file) => file.path === "MEMORY.md")!;
    const secret = directory.files.find((file) => file.path === "secret.md")!;
    store.commitMemoryChanges({
      projectId,
      mode: "author",
      kind: "clear",
      expectedGeneration: directory.generation,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n" },
        { operation: "delete", path: "secret.md", expectedRevision: secret.revision }
      ]
    });
    store.close();

    const database = new DatabaseSync(path, { readOnly: true });
    expect(database.prepare("SELECT content, byte_length, status FROM project_memory_files WHERE path = 'secret.md'").get())
      .toEqual({ content: "", byte_length: 0, status: "deleted" });
    expect(JSON.stringify(database.prepare("SELECT before_json, after_json FROM project_memory_change_files").all()))
      .not.toContain("sensitive remembered text");
    database.close();
  });


  it("imports active V3 items without changing the rollback-readable legacy tables", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-memory-v9-"));
    folders.push(folder);
    const path = join(folder, "project.sqlite");
    const database = new DatabaseSync(path);
    for (const migration of migrations.filter((item) => item.version <= 8)) {
      database.exec("BEGIN IMMEDIATE;");
      database.exec(migration.sql);
      database.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, 'now')").run(migration.version);
      database.exec(`PRAGMA user_version = ${migration.version}`);
      database.exec("COMMIT;");
    }
    database.prepare(
      `INSERT INTO projects (id, title, manuscript_mode, structure_revision, created_at, updated_at)
       VALUES ('project', 'P', 'chapters', 1, '2026-01-01', '2026-01-02')`
    ).run();
    database.prepare(
      "INSERT INTO project_story_info (project_id, title, description, revision, updated_at) VALUES ('project', '', '', 1, '2026-01-02')"
    ).run();
    database.prepare("INSERT INTO project_memory_state (project_id, generation) VALUES ('project', 2)").run();
    const insert = database.prepare(
      `INSERT INTO project_memory_items (
         id, project_id, topic_key, kind, statement, certainty, source, source_quote,
         source_session_id, source_document_id, source_revision, status, supersedes_id,
         superseded_by, last_confirmed_at, generation, created_at, updated_at
       ) VALUES (?, 'project', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`
    );
    insert.run(
      "active", "hidden-ending", "intent", "结局才揭示死亡。", "confirmed", "stuck-author", "最后再说",
      "session", "document", 7, "active", "2026-01-02", 2, "2026-01-01", "2026-01-02"
    );
    insert.run(
      "old", "discarded", "open-question", "不应导入", "tentative", "stuck-author", null,
      null, null, null, "superseded", null, 1, "2026-01-01", "2026-01-01"
    );
    database.close();

    const store = new SqliteStore(path);
    const memory = store.getMemoryDirectory("project");
    expect(memory.generation).toBe(1);
    expect(memory.files.map((file) => file.path)).toEqual(["MEMORY.md", "legacy-memory-0001.md"]);
    const legacy = memory.files.find((file) => file.path === "legacy-memory-0001.md")!;
    expect(legacy.content).toContain("结局才揭示死亡。");
    expect(legacy.content).toContain('"sourceQuote":"最后再说"');
    expect(legacy.content).not.toContain("不应导入");
    store.close();

    const migrated = new DatabaseSync(path, { readOnly: true });
    expect(migrated.prepare("PRAGMA user_version").get()).toEqual({ user_version: 15 });
    expect(migrated.prepare("SELECT id, status FROM project_memory_items ORDER BY id").all()).toEqual([
      { id: "active", status: "active" },
      { id: "old", status: "superseded" }
    ]);
    migrated.close();
    const backupName = readdirSync(folder).find((name) => name.includes("pre-v9"));
    expect(backupName).toBeTruthy();
    const backup = new DatabaseSync(join(folder, backupName!), { readOnly: true });
    expect(backup.prepare("PRAGMA user_version").get()).toEqual({ user_version: 8 });
    expect(backup.prepare("SELECT COUNT(*) AS count FROM project_memory_items").get()).toEqual({ count: 2 });
    backup.close();
  });

  it("removes rollback-readable legacy Memory when the author clears Memory", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-memory-clear-legacy-"));
    folders.push(folder);
    const path = join(folder, "project.sqlite");
    const database = new DatabaseSync(path);
    for (const migration of migrations.filter((item) => item.version <= 8)) {
      database.exec("BEGIN IMMEDIATE;");
      database.exec(migration.sql);
      database.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, 'now')").run(migration.version);
      database.exec(`PRAGMA user_version = ${migration.version}`);
      database.exec("COMMIT;");
    }
    database.prepare(
      `INSERT INTO projects (id, title, manuscript_mode, structure_revision, created_at, updated_at)
       VALUES ('project', 'P', 'chapters', 1, '2026-01-01', '2026-01-02')`
    ).run();
    database.prepare(
      "INSERT INTO project_story_info (project_id, title, description, revision, updated_at) VALUES ('project', '', '', 1, '2026-01-02')"
    ).run();
    database.prepare("INSERT INTO project_memory_state (project_id, generation) VALUES ('project', 2)").run();
    database.prepare(
      `INSERT INTO project_memory_items (
         id, project_id, topic_key, kind, statement, certainty, source, source_quote,
         status, generation, created_at, updated_at
       ) VALUES ('legacy', 'project', 'ending', 'intent', 'Reveal it at the end.',
         'confirmed', 'stuck-author', 'Only at the end', 'active', 2, '2026-01-01', '2026-01-02')`
    ).run();
    database.close();

    const store = new SqliteStore(path);
    const before = store.getMemoryDirectory("project");
    const service = new ProjectMemoryService(store);
    service.clear(
      "project",
      before.generation,
      before.files.map(({ path: filePath, revision }) => ({ path: filePath, revision }))
    );
    store.close();

    const cleared = new DatabaseSync(path, { readOnly: true });
    expect(cleared.prepare("SELECT COUNT(*) AS count FROM project_memory_items WHERE project_id = 'project'").get())
      .toEqual({ count: 0 });
    expect(cleared.prepare("SELECT COUNT(*) AS count FROM project_memory_legacy_imports WHERE project_id = 'project'").get())
      .toEqual({ count: 0 });
    expect(cleared.prepare("SELECT generation FROM project_memory_state WHERE project_id = 'project'").get())
      .toEqual({ generation: 3 });
    cleared.close();
  });

  it("splits larger legacy item collections into bounded topic files", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-memory-v9-chunks-"));
    folders.push(folder);
    const path = join(folder, "project.sqlite");
    const database = new DatabaseSync(path);
    for (const migration of migrations.filter((item) => item.version <= 8)) {
      database.exec("BEGIN IMMEDIATE;");
      database.exec(migration.sql);
      database.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, 'now')").run(migration.version);
      database.exec(`PRAGMA user_version = ${migration.version}`);
      database.exec("COMMIT;");
    }
    database.prepare(
      `INSERT INTO projects (id, title, manuscript_mode, structure_revision, created_at, updated_at)
       VALUES ('project', 'P', 'chapters', 1, '2026-01-01', '2026-01-02')`
    ).run();
    database.prepare(
      "INSERT INTO project_story_info (project_id, title, description, revision, updated_at) VALUES ('project', '', '', 1, '2026-01-02')"
    ).run();
    database.prepare("INSERT INTO project_memory_state (project_id, generation) VALUES ('project', 21)").run();
    const insert = database.prepare(
      `INSERT INTO project_memory_items (
         id, project_id, topic_key, kind, statement, certainty, source, status,
         generation, created_at, updated_at
       ) VALUES (?, 'project', ?, 'intent', ?, 'confirmed', 'author-correction', 'active', ?, '2026-01-01', '2026-01-02')`
    );
    for (let index = 1; index <= 21; index += 1) insert.run(`item-${index}`, `topic-${index}`, `statement-${index}`, index);
    database.close();

    const store = new SqliteStore(path);
    expect(store.getMemoryDirectory("project").files.map((file) => file.path)).toEqual([
      "MEMORY.md",
      "legacy-memory-0001.md",
      "legacy-memory-0002.md"
    ]);
    store.close();
  });

  it("rolls back every file and the change record when SQLite fails mid-commit", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-memory-atomic-"));
    folders.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path, { seed: true });
    const projectId = store.openProject().project.id;
    const root = store.getMemoryDirectory(projectId).files[0];
    store.commitMemoryChanges({
      projectId,
      mode: "migration",
      expectedGeneration: 1,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: root.revision, content: "# Project Memory\n\n- plot\n- style\n" },
        { operation: "create", path: "plot.md", content: "plot" },
        { operation: "create", path: "style.md", content: "style" }
      ]
    });
    const before = store.getMemoryDirectory(projectId);
    const plot = before.files.find((file) => file.path === "plot.md")!;
    const style = before.files.find((file) => file.path === "style.md")!;
    const setup = new DatabaseSync(path);
    setup.exec(`
      CREATE TRIGGER reject_style_memory_update
      BEFORE UPDATE OF content ON project_memory_files
      WHEN NEW.path = 'style.md'
      BEGIN
        SELECT RAISE(ABORT, 'injected memory failure');
      END;
    `);
    setup.close();

    expect(() => store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: before.generation,
      changes: [
        { operation: "update", path: "plot.md", expectedRevision: plot.revision, content: "changed plot" },
        { operation: "update", path: "style.md", expectedRevision: style.revision, content: "changed style" }
      ]
    })).toThrow("injected memory failure");
    expect(store.getMemoryDirectory(projectId).files).toEqual(before.files);
    store.close();

    const inspected = new DatabaseSync(path, { readOnly: true });
    expect(inspected.prepare("SELECT COUNT(*) AS count FROM project_memory_changes").get()).toEqual({ count: 1 });
    const recordedChanges = JSON.stringify(inspected.prepare("SELECT before_json, after_json FROM project_memory_change_files").all());
    expect(recordedChanges).not.toContain('"content"');
    expect(recordedChanges).not.toContain("changed plot");
    expect(recordedChanges).not.toContain("changed style");
    inspected.close();
  });

  it("repairs projects created by older code after a code-only rollback", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-memory-forward-"));
    folders.push(folder);
    const path = join(folder, "project.sqlite");
    new SqliteStore(path).close();

    const oldCode = new DatabaseSync(path);
    oldCode.prepare(
      `INSERT INTO projects (id, title, manuscript_mode, structure_revision, created_at, updated_at)
       VALUES ('rollback-project', 'P', 'chapters', 1, '2026-01-01', '2026-01-02')`
    ).run();
    oldCode.prepare(
      "INSERT INTO project_story_info (project_id, title, description, revision, updated_at) VALUES ('rollback-project', '', '', 1, '2026-01-02')"
    ).run();
    oldCode.prepare("INSERT INTO project_memory_state (project_id, generation) VALUES ('rollback-project', 1)").run();
    oldCode.prepare(
      `INSERT INTO project_memory_items (
         id, project_id, topic_key, kind, statement, certainty, source, status,
         generation, created_at, updated_at
       ) VALUES ('rollback-memory', 'rollback-project', 'voice', 'constraint', 'Keep the voice restrained.',
         'confirmed', 'author-correction', 'active', 1, '2026-01-01', '2026-01-02')`
    ).run();
    oldCode.close();

    const current = new SqliteStore(path);
    expect(current.getMemoryDirectory("rollback-project").files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "MEMORY.md" }),
      expect.objectContaining({ path: "legacy-memory-0001.md", content: expect.stringContaining("Keep the voice restrained.") })
    ]));
    current.close();
  });

  it("reconciles V3 Memory edits made to an existing project during a code-only rollback", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-memory-rollback-edit-"));
    folders.push(folder);
    const path = join(folder, "project.sqlite");
    const initial = new SqliteStore(path, { seed: true });
    const projectId = initial.openProject().project.id;
    initial.close();

    const oldCode = new DatabaseSync(path);
    oldCode.prepare(
      `INSERT INTO project_memory_items (
         id, project_id, topic_key, kind, statement, certainty, source, status,
         generation, created_at, updated_at
       ) VALUES ('rollback-edit', ?, 'voice', 'constraint', 'Keep the voice restrained.',
         'confirmed', 'author-correction', 'active', 1, '2026-01-01', '2026-01-02')`
    ).run(projectId);
    oldCode.close();

    const reconciled = new SqliteStore(path);
    expect(reconciled.getMemoryDirectory(projectId).files).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: expect.stringContaining("Keep the voice restrained.") })
    ]));
    reconciled.close();

    const rollbackAgain = new DatabaseSync(path);
    rollbackAgain.prepare("UPDATE project_memory_items SET status = 'superseded' WHERE id = 'rollback-edit'").run();
    rollbackAgain.close();

    const removed = new SqliteStore(path);
    expect(JSON.stringify(removed.getMemoryDirectory(projectId))).not.toContain("Keep the voice restrained.");
    removed.close();
  });
});
