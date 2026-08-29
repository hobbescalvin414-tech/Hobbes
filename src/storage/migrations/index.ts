export type Migration = {
  version: number;
  sql: string;
};

export const migrations: Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE documents (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind = 'chapter'),
        title TEXT NOT NULL,
        order_index INTEGER NOT NULL,
        content_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE annotations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('author-intent', 'author-note', 'ai-note')),
        text TEXT NOT NULL,
        anchor_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `
  },
  {
    version: 2,
    sql: `
      CREATE TABLE annotations_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('author-intent', 'author-note')),
        text TEXT NOT NULL,
        anchor_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      INSERT INTO annotations_v2
      SELECT id, project_id, document_id, kind, text, anchor_json, created_at
      FROM annotations
      WHERE kind IN ('author-intent', 'author-note');

      DROP TABLE annotations;
      ALTER TABLE annotations_v2 RENAME TO annotations;
    `
  }
];
