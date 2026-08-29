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
  },
  {
    version: 3,
    sql: `
      CREATE TABLE project_memory_state (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE project_memory_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        topic_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('intent', 'constraint', 'open-question')),
        statement TEXT NOT NULL,
        certainty TEXT NOT NULL CHECK (certainty IN ('confirmed', 'likely', 'tentative')),
        source TEXT NOT NULL CHECK (source IN ('stuck-author', 'author-correction')),
        source_quote TEXT,
        source_session_id TEXT,
        source_document_id TEXT,
        source_revision INTEGER,
        status TEXT NOT NULL CHECK (status IN ('active', 'superseded')),
        supersedes_id TEXT REFERENCES project_memory_items(id),
        superseded_by TEXT REFERENCES project_memory_items(id),
        last_confirmed_at TEXT,
        generation INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX project_memory_active
      ON project_memory_items(project_id, status, generation DESC);

      CREATE TABLE invocations (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        task_version INTEGER NOT NULL,
        prompt_version TEXT NOT NULL,
        schema_version TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        loop_calls INTEGER NOT NULL,
        provider_requests INTEGER NOT NULL,
        tool_names_json TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        input_revision INTEGER,
        status TEXT NOT NULL CHECK (status IN ('succeeded', 'cancelled', 'deadline', 'failed')),
        error_kind TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL
      );
    `
  },
  {
    version: 4,
    sql: `
      ALTER TABLE invocations RENAME TO invocations_v3;

      CREATE TABLE invocations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        task_version INTEGER NOT NULL,
        prompt_version TEXT NOT NULL,
        schema_version TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        loop_calls INTEGER NOT NULL,
        provider_requests INTEGER NOT NULL,
        tool_names_json TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        input_revision INTEGER,
        status TEXT NOT NULL CHECK (status IN ('succeeded', 'cancelled', 'deadline', 'failed')),
        error_kind TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL
      );

      INSERT INTO invocations (
        id, project_id, task_id, task_version, prompt_version, schema_version, provider, model,
        loop_calls, provider_requests, tool_names_json, input_tokens, output_tokens,
        total_tokens, input_revision, status, error_kind, started_at, finished_at
      )
      -- V3 opened the oldest project and had no project field, so legacy
      -- records are attributed to that same project during the upgrade.
      SELECT
        id, (SELECT id FROM projects ORDER BY created_at, id LIMIT 1), task_id, task_version,
        prompt_version, schema_version, provider, model, loop_calls, provider_requests,
        tool_names_json, input_tokens, output_tokens, total_tokens, input_revision,
        status, error_kind, started_at, finished_at
      FROM invocations_v3;

      DROP TABLE invocations_v3;
      CREATE INDEX invocations_by_project ON invocations(project_id, started_at);
    `
  },
  {
    version: 5,
    sql: `
      ALTER TABLE invocations ADD COLUMN error_message TEXT;
      ALTER TABLE invocations ADD COLUMN trace_json TEXT NOT NULL DEFAULT '[]';
    `
  }
];
