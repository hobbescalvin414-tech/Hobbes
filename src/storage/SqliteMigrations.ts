import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { migrations } from "./migrations";

export function runSqliteMigrations(database: DatabaseSync, path: string): void {
  const version = Number(database.prepare("PRAGMA user_version").get()?.user_version ?? 0);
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
}
