import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { MEMORY_LIMITS } from "../domain/memoryFiles";
import { migrations } from "./migrations";

export function runSqliteMigrations(database: DatabaseSync, path: string): void {
  const version = Number(database.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  const hasTable = (name:string) => database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (version > 18 && (version < 24 || version > 26 || (version===26 && !hasTable("chat_views")) || !hasTable("author_profiles") || (version>=25 && !hasTable("semantic_settings")))) {
    throw new Error("无法打开试验版或更新版本的项目库，请使用对应版本或独立数据目录。");
  }
  database.exec("PRAGMA journal_mode = WAL;");
  for (const migration of migrations.filter((item) => item.version > version)) {
    if (migration.version >= 7 && version > 0) backUpBeforeMigration(database, path, migration.version);
    database.exec("BEGIN IMMEDIATE;");
    try {
      database.exec(migration.sql);
      database
        .prepare("INSERT INTO migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, new Date().toISOString());
      database.exec(`PRAGMA user_version = ${migration.version};`);
      if (migration.version >= 7) checkIntegrity(database, migration.version);
      database.exec("COMMIT;");
    } catch (error) {
      database.exec("ROLLBACK;");
      throw error;
    }
  }
}

function backUpBeforeMigration(database: DatabaseSync, path: string, version: number): void {
  if (path === ":memory:") return;
  let backupPath = `${path}.pre-v${version}.sqlite`;
  let suffix = 1;
  while (existsSync(backupPath)) {
    backupPath = `${path}.pre-v${version}-${suffix}.sqlite`;
    suffix += 1;
  }
  database.prepare("VACUUM INTO ?").run(backupPath);
  const backup = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const result = backup.prepare("PRAGMA quick_check").get() as { quick_check: string };
    if (result.quick_check !== "ok") throw new Error(`Pre-V${version} backup failed quick_check: ${result.quick_check}`);
  } finally {
    backup.close();
  }
}

function checkIntegrity(database: DatabaseSync, version: number): void {
  const foreignKeys = database.prepare("PRAGMA foreign_key_check").all();
  if (foreignKeys.length > 0) throw new Error(`V${version} migration failed foreign_key_check`);
  const result = database.prepare("PRAGMA quick_check").get() as { quick_check: string };
  if (result.quick_check !== "ok") throw new Error(`V${version} migration failed quick_check: ${result.quick_check}`);
  if (version >= 9) {
    const invalid = database.prepare(`
      SELECT project_id
      FROM project_memory_files
      WHERE status = 'active'
      GROUP BY project_id
      HAVING
        SUM(CASE WHEN path = 'MEMORY.md' THEN 1 ELSE 0 END) <> 1 OR
        COUNT(*) > ${MEMORY_LIMITS.files} OR
        SUM(byte_length) > ${MEMORY_LIMITS.directoryBytes} OR
        MAX(CASE WHEN path = 'MEMORY.md' THEN byte_length ELSE 0 END) > ${MEMORY_LIMITS.indexBytes} OR
        MAX(CASE WHEN path <> 'MEMORY.md' THEN byte_length ELSE 0 END) > ${MEMORY_LIMITS.topicBytes}
      LIMIT 1
    `).get();
    if (invalid) throw new Error(`V${version} migration produced an invalid Memory directory`);
  }
}
