import { createHash, randomUUID } from "node:crypto";
import { storedClaims } from "../domain/memoryClaims";
import type { DatabaseSync } from "node:sqlite";
import {
  MEMORY_INDEX_PATH,
  legacyMemoryFiles,
  legacyMemoryIndex,
  memoryByteLength,
  memoryMetadata,
  validateMemoryDirectory,
  type CommitMemoryChangesInput,
  type MemoryCommitResult,
  type MemoryDirectorySnapshot,
  type MemoryFile,
  type MemoryFileChange
} from "../domain/memoryFiles";
import type { LegacyProjectMemoryItem } from "../domain/legacyMemory";
import { validateChanges, type MemoryFileStore } from "./MemoryFileStore";
import { memoryFromRow, type MemoryRow } from "./SqliteRows";

type MemoryFileRow = {
  claims_json: string | null;
  project_id: string;
  path: string;
  content: string;
  name: string | null;
  description: string | null;
  file_type: string | null;
  byte_length: number;
  revision: number;
  status: "active" | "deleted";
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

export class SqliteMemoryFileStore implements MemoryFileStore {
  constructor(private readonly database: DatabaseSync) {}

  ensureProjects(): void {
    const projects = this.database.prepare(
      `SELECT projects.id, projects.updated_at
       FROM projects
       LEFT JOIN project_memory_directories ON project_memory_directories.project_id = projects.id
       WHERE project_memory_directories.project_id IS NULL
       ORDER BY projects.id`
    ).all() as unknown as Array<{ id: string; updated_at: string }>;
    if (projects.length > 0) {
      this.database.exec("BEGIN IMMEDIATE;");
      try {
        for (const project of projects) {
          const rows = this.database.prepare(
            "SELECT * FROM project_memory_items WHERE project_id = ? AND status = 'active' ORDER BY generation, created_at, id"
          ).all(project.id) as unknown as MemoryRow[];
          const items = rows.map(memoryFromRow);
          this.initializeProject(project.id, project.updated_at, items);
          const files = legacyMemoryFiles(items);
          for (const [index, item] of items.entries()) {
            this.recordLegacyImport(item.id, item.projectId, files[Math.floor(index / 20)].path, project.updated_at);
          }
        }
        this.database.exec("COMMIT;");
      } catch (error) {
        this.database.exec("ROLLBACK;");
        throw error;
      }
    }
    const retired = this.database.prepare(
      `SELECT imported.item_id, imported.project_id, imported.path
       FROM project_memory_legacy_imports AS imported
       JOIN project_memory_items AS items ON items.id = imported.item_id
       WHERE items.status <> 'active'
       ORDER BY imported.project_id, imported.path`
    ).all() as unknown as Array<{ item_id: string; project_id: string; path: string }>;
    const retiredByProject = new Map<string, Array<{ itemId: string; path: string }>>();
    for (const row of retired) {
      const entries = retiredByProject.get(row.project_id) ?? [];
      entries.push({ itemId: row.item_id, path: row.path });
      retiredByProject.set(row.project_id, entries);
    }
    for (const [projectId, entries] of retiredByProject) this.removeRollbackItems(projectId, entries);
    const pending = this.database.prepare(
      `SELECT items.*
       FROM project_memory_items AS items
       JOIN project_memory_directories AS directories ON directories.project_id = items.project_id
       LEFT JOIN project_memory_legacy_imports AS imported ON imported.item_id = items.id
       WHERE items.status = 'active' AND imported.item_id IS NULL
       ORDER BY items.project_id, items.generation, items.created_at, items.id`
    ).all() as unknown as MemoryRow[];
    const byProject = new Map<string, LegacyProjectMemoryItem[]>();
    for (const item of pending.map(memoryFromRow)) {
      const items = byProject.get(item.projectId) ?? [];
      items.push(item);
      byProject.set(item.projectId, items);
    }
    for (const [projectId, items] of byProject) this.importRollbackItems(projectId, items);
  }

  initializeProject(projectId: string, now: string, legacyItems: readonly LegacyProjectMemoryItem[] = []): void {
    const legacy = legacyMemoryFiles(legacyItems);
    const index = legacyMemoryIndex(legacy);
    validateMemoryDirectory([
      { path: MEMORY_INDEX_PATH, content: index },
      ...legacy
    ]);
    this.database.prepare("INSERT INTO project_memory_directories (project_id, generation) VALUES (?, 1)").run(projectId);
    this.database.prepare(
      `INSERT INTO project_memory_files
       (project_id, path, content, byte_length, revision, status, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, 1, 'active', ?, ?, NULL)`
    ).run(projectId, MEMORY_INDEX_PATH, index, memoryByteLength(index), now, now);
    for (const file of legacy) {
      this.database.prepare(
        `INSERT INTO project_memory_files
         (project_id, path, content, byte_length, revision, status, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, 1, 'active', ?, ?, NULL)`
      ).run(projectId, file.path, file.content, memoryByteLength(file.content), now, now);
    }
  }

  getMemoryDirectory(projectId: string): MemoryDirectorySnapshot {
    const generation = this.generation(projectId);
    const rows = this.database.prepare(
      "SELECT * FROM project_memory_files WHERE project_id = ? AND status = 'active' ORDER BY CASE WHEN path = 'MEMORY.md' THEN 0 ELSE 1 END, path"
    ).all(projectId) as unknown as MemoryFileRow[];
    return { generation, files: rows.map(fileFromRow) };
  }

  commitMemoryChanges(input: CommitMemoryChangesInput): MemoryCommitResult {
    validateChanges(input);
    const nested = this.database.isTransaction;
    const commit = nested ? "RELEASE memory_changes;" : "COMMIT;";
    const rollback = nested ? "ROLLBACK TO memory_changes; RELEASE memory_changes;" : "ROLLBACK;";
    this.database.exec(nested ? "SAVEPOINT memory_changes;" : "BEGIN IMMEDIATE;");
    try {
      const generation = this.generation(input.projectId);
      if (input.changes.length === 0) {
        this.database.exec(commit);
        return { status: "committed", generation, changedFiles: [] };
      }
      const structural = input.changes.some((change) => change.operation !== "update");
      const conflicts: Extract<MemoryCommitResult, { status: "conflict" }>["files"] = [];
      if (structural && generation !== input.expectedGeneration) {
        conflicts.push({ path: MEMORY_INDEX_PATH, reason: "directory-changed" });
      }
      const current = new Map<string, MemoryFileRow | undefined>();
      for (const change of input.changes) {
        const row = this.database.prepare(
          "SELECT * FROM project_memory_files WHERE project_id = ? AND path = ?"
        ).get(input.projectId, change.path) as MemoryFileRow | undefined;
        current.set(change.path, row);
        if (change.operation === "create") {
          if (row?.status === "active") conflicts.push({ path: change.path, currentRevision: row.revision, reason: "file-created" });
        } else if (!row || row.status === "deleted") {
          conflicts.push({ path: change.path, expectedRevision: change.expectedRevision, reason: "file-deleted" });
        } else if (row.revision !== change.expectedRevision) {
          conflicts.push({ path: change.path, expectedRevision: change.expectedRevision, currentRevision: row.revision, reason: "content-changed" });
        }
      }
      if (conflicts.length > 0) {
        this.database.exec(rollback);
        return { status: "conflict", generation, files: dedupeConflicts(conflicts) };
      }

      const now = new Date().toISOString();
      const changeId = randomUUID();
      const resultGeneration = structural ? generation + 1 : generation;
      this.database.prepare(
        `INSERT INTO project_memory_changes
         (id, project_id, invocation_id, mode, kind, summary, base_generation, result_generation, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        changeId,
        input.projectId,
        input.invocationId ?? null,
        input.mode,
        input.kind ?? "agent",
        input.summary ?? null,
        generation,
        resultGeneration,
        now
      );
      for (const change of input.changes) {
        const before = current.get(change.path);
        this.applyChange(input.projectId, change, before, now);
        const after = this.database.prepare(
          "SELECT * FROM project_memory_files WHERE project_id = ? AND path = ?"
        ).get(input.projectId, change.path) as MemoryFileRow;
        this.database.prepare(
          `INSERT INTO project_memory_change_files
           (change_id, path, operation, before_json, after_json) VALUES (?, ?, ?, ?, ?)`
        ).run(changeId, change.path, change.operation, changeMetadata(before), changeMetadata(after));
      }
      const activeRows = this.database.prepare(
        "SELECT * FROM project_memory_files WHERE project_id = ? AND status = 'active' ORDER BY path"
      ).all(input.projectId) as unknown as MemoryFileRow[];
      validateMemoryDirectory(activeRows.map(fileFromRow));
      if (structural) {
        this.database.prepare("UPDATE project_memory_directories SET generation = ? WHERE project_id = ?")
          .run(resultGeneration, input.projectId);
      }
      if (input.kind === "clear") {
        this.database.prepare("DELETE FROM project_memory_items WHERE project_id = ?").run(input.projectId);
        this.database.prepare(
          "UPDATE project_memory_state SET generation = generation + 1 WHERE project_id = ?"
        ).run(input.projectId);
      }
      this.database.exec(commit);
      return { status: "committed", generation: resultGeneration, changedFiles: input.changes.map((change) => change.path) };
    } catch (error) {
      if (this.database.isTransaction) this.database.exec(rollback);
      throw error;
    }
  }

  private applyChange(projectId: string, change: MemoryFileChange, before: MemoryFileRow | undefined, now: string): void {
    if (change.operation === "delete") {
      this.database.prepare(
        `UPDATE project_memory_files
         SET content = '', claims_json = NULL, name = NULL, description = NULL, file_type = NULL, byte_length = 0,
             revision = revision + 1, status = 'deleted', updated_at = ?, deleted_at = ?
         WHERE project_id = ? AND path = ?`
      ).run(now, now, projectId, change.path);
      return;
    }
    const revision = before ? before.revision + 1 : 1;
    const createdAt = before?.created_at ?? now;
    const metadata = memoryMetadata(change.content);
    this.database.prepare(
      `INSERT INTO project_memory_files (
         project_id, path, content, claims_json, name, description, file_type, byte_length,
         revision, status, created_at, updated_at, deleted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)
       ON CONFLICT(project_id, path) DO UPDATE SET
         content = excluded.content,
         claims_json = excluded.claims_json,
         name = excluded.name,
         description = excluded.description,
         file_type = excluded.file_type,
         byte_length = excluded.byte_length,
         revision = excluded.revision,
         status = 'active',
         updated_at = excluded.updated_at,
         deleted_at = NULL`
    ).run(
      projectId,
      change.path,
      change.content,
      change.claims?.length ? JSON.stringify(change.claims) : null,
      metadata.name ?? null,
      metadata.description ?? null,
      metadata.type ?? null,
      memoryByteLength(change.content),
      revision,
      createdAt,
      now
    );
  }

  private generation(projectId: string): number {
    const row = this.database.prepare(
      "SELECT generation FROM project_memory_directories WHERE project_id = ?"
    ).get(projectId) as { generation: number } | undefined;
    if (!row) throw new Error("未找到项目");
    return row.generation;
  }

  private importRollbackItems(projectId: string, items: readonly LegacyProjectMemoryItem[]): void {
    const directory = this.getMemoryDirectory(projectId);
    const root = directory.files.find((file) => file.path === MEMORY_INDEX_PATH);
    if (!root) throw new Error("项目 Memory 缺少 MEMORY.md");
    const additions = items.map((item) => ({
      item,
      path: `legacy-memory-${createHash("sha256").update(item.id).digest("hex").slice(0, 24)}.md`,
      content: legacyMemoryFiles([item])[0].content
    }));
    const links = additions
      .filter(({ path }) => !root.content.includes(`](${path})`))
      .map(({ path }) => `- [恢复的 Memory](${path})`);
    const rootContent = links.length > 0
      ? `${root.content.trimEnd()}\n\n${links.join("\n")}\n`
      : root.content;
    const changes: MemoryFileChange[] = [];
    if (rootContent !== root.content) {
      changes.push({ operation: "update", path: MEMORY_INDEX_PATH, expectedRevision: root.revision, content: rootContent });
    }
    for (const addition of additions) {
      const current = directory.files.find((file) => file.path === addition.path);
      if (!current) changes.push({ operation: "create", path: addition.path, content: addition.content });
      else if (current.content !== addition.content) {
        changes.push({ operation: "update", path: addition.path, expectedRevision: current.revision, content: addition.content });
      }
    }
    if (changes.length > 0) {
      const result = this.commitMemoryChanges({
        projectId,
        mode: "migration",
        kind: "migration",
        summary: "Recover Memory written during code rollback",
        expectedGeneration: directory.generation,
        changes
      });
      if (result.status === "conflict") throw new Error("回滚数据协调期间，项目 Memory 发生变化");
    }
    const now = new Date().toISOString();
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      for (const addition of additions) this.recordLegacyImport(addition.item.id, projectId, addition.path, now);
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  private removeRollbackItems(projectId: string, entries: readonly { itemId: string; path: string }[]): void {
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const directory = this.getMemoryDirectory(projectId);
      const root = directory.files.find((file) => file.path === MEMORY_INDEX_PATH);
      if (!root) throw new Error("项目 Memory 缺少 MEMORY.md");
      const changes: MemoryFileChange[] = [];
      const removed = new Set<string>();
      const reconciled: string[] = [];
      for (const path of new Set(entries.map((entry) => entry.path))) {
        const current = directory.files.find((file) => file.path === path);
        let content = current?.content;
        for (const entry of entries.filter((item) => item.path === path)) {
          const item = this.database.prepare(
            "SELECT topic_key, statement FROM project_memory_items WHERE id = ? AND project_id = ? AND status <> 'active'"
          ).get(entry.itemId, projectId) as { topic_key: string; statement: string } | undefined;
          if (!item) continue;
          if (content === undefined) { reconciled.push(entry.itemId); continue; }
          const next = removeLegacySection(content, entry.itemId, item);
          // Agent-rewritten or ambiguous sections are retained rather than
          // treating the original import's whole file as disposable.
          if (next === undefined) continue;
          content = next;
          reconciled.push(entry.itemId);
        }
        if (!current || content === undefined || content === current.content) continue;
        const active = this.database.prepare(`SELECT 1 FROM project_memory_legacy_imports imported
          JOIN project_memory_items items ON items.id = imported.item_id
          WHERE imported.project_id = ? AND imported.path = ? AND items.status = 'active' LIMIT 1`).get(projectId, path);
        const customLink = root.content.split("\n").some((line) => line.includes(`](${path})`) && !isLegacyLink(line, path));
        if (!active && !customLink && content.trim() === LEGACY_HEADER.trim()) {
          removed.add(path);
          changes.push({ operation: "delete", path, expectedRevision: current.revision });
        } else {
          changes.push({ operation: "update", path, expectedRevision: current.revision, content });
        }
      }
      if (removed.size > 0) {
        const content = root.content.split("\n").filter((line) => ![...removed].some((path) => isLegacyLink(line, path))).join("\n");
        changes.push({ operation: "update", path: MEMORY_INDEX_PATH, expectedRevision: root.revision, content });
      }
      if (changes.length > 0) {
        const result = this.commitMemoryChanges({ projectId, mode: "migration", kind: "migration",
          summary: "Reconcile Memory removed during code rollback", expectedGeneration: directory.generation, changes });
        if (result.status === "conflict") throw new Error("回滚数据协调期间，项目 Memory 发生变化");
      }
      for (const itemId of reconciled) {
        this.database.prepare("DELETE FROM project_memory_legacy_imports WHERE item_id = ?").run(itemId);
      }
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  private recordLegacyImport(itemId: string, projectId: string, path: string, importedAt: string): void {
    this.database.prepare(
      `INSERT OR IGNORE INTO project_memory_legacy_imports (item_id, project_id, path, imported_at)
       VALUES (?, ?, ?, ?)`
    ).run(itemId, projectId, path, importedAt);
  }
}

const LEGACY_HEADER = "# 导入的项目 Memory\n\n以下有效观察从 Hobbes 早期基于条目的 Memory 中导入。\n\n";

function isLegacyLink(line: string, path: string): boolean {
  return line === `- [导入的 Memory](${path})` || line === `- [恢复的 Memory](${path})`;
}

function removeLegacySection(content: string, itemId: string, item: { topic_key: string; statement: string }): string | undefined {
  const matches: Array<{ start: number; end: number }> = [];
  const metadata = /<details><summary>导入的元数据<\/summary>\n\n```json\n([\s\S]*?)\n```\n\n<\/details>/gu;
  for (const match of content.matchAll(metadata)) {
    let value: { id?: unknown; topicKey?: unknown } | null;
    try { value = JSON.parse(match[1]) as typeof value; } catch { continue; }
    if (value?.id !== itemId) continue;
    const prefix = `## ${item.topic_key}\n\n${item.statement}\n\n`;
    const start = match.index - prefix.length;
    if (value.topicKey !== item.topic_key || start < 0 ||
        (start > 0 && content[start - 1] !== "\n") || content.slice(start, match.index) !== prefix) return undefined;
    matches.push({ start, end: match.index + match[0].length });
  }
  if (matches.length !== 1) return undefined;
  const [{ start, end }] = matches;
  return content.slice(0, start) + content.slice(end);
}

function fileFromRow(row: MemoryFileRow): MemoryFile {
  return {
    path: row.path,
    content: row.content,
    ...(row.claims_json ? { claims: storedClaims.parse(JSON.parse(row.claims_json)) } : {}),
    name: row.name ?? undefined,
    description: row.description ?? undefined,
    type: row.file_type ?? undefined,
    byteLength: row.byte_length,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function changeMetadata(row: MemoryFileRow | undefined): string | null {
  if (!row) return null;
  return JSON.stringify({
    revision: row.revision,
    status: row.status,
    byteLength: row.byte_length,
    contentHash: createHash("sha256").update(row.content).digest("hex")
  });
}

function dedupeConflicts(conflicts: Extract<MemoryCommitResult, { status: "conflict" }>["files"]): typeof conflicts {
  const seen = new Set<string>();
  return conflicts.filter((conflict) => {
    const key = `${conflict.path}:${conflict.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
