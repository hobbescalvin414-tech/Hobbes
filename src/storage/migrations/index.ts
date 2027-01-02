export type Migration = {
  version: number;
  sql: string;
};

import { historySql } from "./history";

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
  },
  {
    version: 6,
    sql: `
      CREATE TABLE runtime_journals (
        invocation_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE runtime_journal_events (
        event_id TEXT PRIMARY KEY,
        invocation_id TEXT NOT NULL REFERENCES runtime_journals(invocation_id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        version INTEGER NOT NULL,
        occurred_at TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        UNIQUE(invocation_id, sequence)
      );

      CREATE INDEX runtime_journal_events_by_invocation
      ON runtime_journal_events(invocation_id, sequence);

      CREATE TABLE runtime_content_refs (
        id TEXT PRIMARY KEY,
        invocation_id TEXT NOT NULL REFERENCES runtime_journals(invocation_id) ON DELETE CASCADE,
        media_type TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        storage_class TEXT NOT NULL CHECK (storage_class IN ('ephemeral', 'session')),
        content BLOB NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX runtime_content_refs_by_invocation
      ON runtime_content_refs(invocation_id, created_at);

      CREATE TABLE runtime_audit_events (
        event_id TEXT PRIMARY KEY,
        invocation_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        product_session_id TEXT,
        task_id TEXT NOT NULL,
        task_version TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        event_type TEXT NOT NULL,
        status TEXT,
        request_id TEXT,
        tool_name TEXT,
        terminal_name TEXT,
        content_hash TEXT,
        byte_length INTEGER,
        token_length INTEGER,
        source_revision INTEGER,
        prompt_version TEXT,
        schema_version TEXT,
        duration_ms INTEGER,
        input_tokens INTEGER,
        output_tokens INTEGER,
        total_tokens INTEGER,
        estimated_cost_usd REAL,
        retry_count INTEGER,
        compaction_count INTEGER,
        error_code TEXT,
        occurred_at TEXT NOT NULL,
        UNIQUE(invocation_id, sequence)
      );

      CREATE INDEX runtime_audit_events_by_invocation
      ON runtime_audit_events(invocation_id, sequence);
      CREATE INDEX runtime_audit_events_by_project
      ON runtime_audit_events(project_id, occurred_at);
    `
  },
  {
    version: 7,
    sql: `
      ALTER TABLE projects
      ADD COLUMN manuscript_mode TEXT NOT NULL DEFAULT 'chapters'
      CHECK (manuscript_mode IN ('single', 'chapters'));

      ALTER TABLE projects
      ADD COLUMN structure_revision INTEGER NOT NULL DEFAULT 1
      CHECK (structure_revision >= 1);

      ALTER TABLE projects
      ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';

      UPDATE projects
      SET updated_at = created_at
      WHERE updated_at = '';

      CREATE TABLE project_story_info (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        updated_at TEXT NOT NULL
      );

      INSERT INTO project_story_info (project_id, title, description, revision, updated_at)
      SELECT id, '', '', 1, updated_at
      FROM projects;

      CREATE TABLE device_preferences (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        last_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        font TEXT NOT NULL CHECK (font IN ('serif', 'system')),
        font_size TEXT NOT NULL CHECK (font_size IN ('small', 'standard', 'large')),
        line_height TEXT NOT NULL CHECK (line_height IN ('compact', 'comfortable', 'loose')),
        manuscript_width TEXT NOT NULL CHECK (manuscript_width IN ('narrow', 'standard', 'wide')),
        updated_at TEXT NOT NULL
      );

      INSERT INTO device_preferences (
        singleton_id, last_project_id, font, font_size, line_height, manuscript_width, updated_at
      ) VALUES (
        1, NULL, 'serif', 'standard', 'comfortable', 'standard',
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      );

      WITH ranked AS (
        SELECT
          id,
          ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY order_index, id) - 1 AS normalized_order
        FROM documents
      )
      UPDATE documents
      SET order_index = (
        SELECT normalized_order FROM ranked WHERE ranked.id = documents.id
      );

      CREATE UNIQUE INDEX documents_project_order_unique
      ON documents(project_id, order_index);

      CREATE INDEX documents_by_project
      ON documents(project_id, order_index, id);

      CREATE TABLE document_recovery (
        document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
        base_revision INTEGER NOT NULL,
        content_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `
  },
  {
    version: 8,
    sql: `
      ALTER TABLE documents
      ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active', 'trashed'));

      ALTER TABLE documents
      ADD COLUMN deleted_at TEXT;

      ALTER TABLE annotations
      ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active', 'trashed'));

      ALTER TABLE annotations
      ADD COLUMN deleted_at TEXT;

      DROP INDEX documents_project_order_unique;

      CREATE UNIQUE INDEX documents_active_project_order_unique
      ON documents(project_id, order_index)
      WHERE status = 'active';

      CREATE INDEX documents_by_project_status
      ON documents(project_id, status, order_index, id);

      CREATE INDEX annotations_by_project_status
      ON annotations(project_id, status, created_at, id);
    `
  },
  {
    version: 9,
    sql: `
      CREATE TABLE project_memory_directories (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1)
      );

      CREATE TABLE project_memory_files (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        content TEXT NOT NULL,
        name TEXT,
        description TEXT,
        file_type TEXT,
        byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        status TEXT NOT NULL CHECK (status IN ('active', 'deleted')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        PRIMARY KEY (project_id, path),
        CHECK (path <> '' AND path NOT LIKE '/%' AND instr(path, '..') = 0),
        CHECK ((status = 'active' AND deleted_at IS NULL) OR (status = 'deleted' AND deleted_at IS NOT NULL)),
        CHECK (path <> 'MEMORY.md' OR status = 'active')
      );

      CREATE INDEX project_memory_files_active
      ON project_memory_files(project_id, status, updated_at DESC, path);

      CREATE TRIGGER project_memory_root_no_delete
      BEFORE DELETE ON project_memory_files
      WHEN OLD.path = 'MEMORY.md'
      BEGIN
        SELECT RAISE(ABORT, '不得删除 MEMORY.md');
      END;

      CREATE TRIGGER project_memory_root_no_rename_or_trash
      BEFORE UPDATE OF path, status ON project_memory_files
      WHEN OLD.path = 'MEMORY.md' AND (NEW.path <> 'MEMORY.md' OR NEW.status <> 'active')
      BEGIN
        SELECT RAISE(ABORT, 'MEMORY.md cannot be renamed or deleted');
      END;

      CREATE TABLE project_memory_changes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        invocation_id TEXT,
        mode TEXT NOT NULL CHECK (mode IN ('interactive', 'cruising', 'author', 'migration')),
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'clear', 'migration')),
        summary TEXT,
        base_generation INTEGER NOT NULL CHECK (base_generation >= 0),
        result_generation INTEGER NOT NULL CHECK (result_generation >= 1),
        created_at TEXT NOT NULL
      );

      CREATE INDEX project_memory_changes_by_project
      ON project_memory_changes(project_id, created_at DESC, id);

      CREATE TABLE project_memory_change_files (
        change_id TEXT NOT NULL REFERENCES project_memory_changes(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        operation TEXT NOT NULL CHECK (operation IN ('create', 'update', 'delete')),
        before_json TEXT,
        after_json TEXT,
        PRIMARY KEY (change_id, path),
        CHECK (before_json IS NOT NULL OR after_json IS NOT NULL)
      );

      CREATE TABLE project_memory_legacy_imports (
        item_id TEXT PRIMARY KEY REFERENCES project_memory_items(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        imported_at TEXT NOT NULL
      );

      CREATE INDEX project_memory_legacy_imports_by_project
      ON project_memory_legacy_imports(project_id, path);

      INSERT INTO project_memory_directories (project_id, generation)
      SELECT id, 1 FROM projects;

      INSERT INTO project_memory_files (
        project_id, path, content, byte_length, revision, status, created_at, updated_at, deleted_at
      )
      SELECT
        projects.id,
        'MEMORY.md',
        '# 项目 Memory\n',
        length(CAST('# 项目 Memory\n' AS BLOB)),
        1,
        'active',
        projects.updated_at,
        projects.updated_at,
        NULL
      FROM projects;

      INSERT INTO project_memory_files (
        project_id, path, content, byte_length, revision, status, created_at, updated_at, deleted_at
      )
      WITH ordered AS (
        SELECT
          project_id,
          ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY generation, created_at, id) AS ordinal,
          created_at,
          updated_at,
          '## ' || topic_key || '\n\n' || statement ||
          '\n\n<details><summary>导入的元数据</summary>\n\n' ||
          '\`\`\`json\n' || json_object(
            'id', id,
            'topicKey', topic_key,
            'kind', kind,
            'certainty', certainty,
            'source', source,
            'sourceQuote', source_quote,
            'sourceSessionId', source_session_id,
            'sourceDocumentId', source_document_id,
            'sourceRevision', source_revision,
            'lastConfirmedAt', last_confirmed_at,
            'generation', generation,
            'createdAt', created_at,
            'updatedAt', updated_at
          ) || '\n\`\`\`\n\n</details>\n' AS content
        FROM project_memory_items
        WHERE status = 'active'
      ), grouped AS (
        SELECT
          project_id,
          CAST((ordinal - 1) / 20 AS INTEGER) + 1 AS chunk,
          '# 导入的项目 Memory\n\n以下有效观察从 Hobbes 早期基于条目的 Memory 中导入。\n\n' ||
            group_concat(content, '\n\n') AS content,
          min(created_at) AS created_at,
          max(updated_at) AS updated_at
        FROM (SELECT * FROM ordered ORDER BY project_id, ordinal)
        GROUP BY project_id, CAST((ordinal - 1) / 20 AS INTEGER)
      )
      SELECT
        project_id,
        printf('legacy-memory-%04d.md', chunk),
        content,
        length(CAST(content AS BLOB)),
        1,
        'active',
        created_at,
        updated_at,
        NULL
      FROM grouped;

      UPDATE project_memory_files
      SET content = '# 项目 Memory\n\n' || COALESCE((
        SELECT group_concat(link, '\n') || '\n'
        FROM (
          SELECT '- [导入的 Memory](' || imported.path || ')' AS link
          FROM project_memory_files AS imported
          WHERE imported.project_id = project_memory_files.project_id
            AND imported.path LIKE 'legacy-memory-%.md'
          ORDER BY imported.path
        )
      ), ''),
      byte_length = length(CAST('# 项目 Memory\n\n' || COALESCE((
        SELECT group_concat(link, '\n') || '\n'
        FROM (
          SELECT '- [导入的 Memory](' || imported.path || ')' AS link
          FROM project_memory_files AS imported
          WHERE imported.project_id = project_memory_files.project_id
            AND imported.path LIKE 'legacy-memory-%.md'
          ORDER BY imported.path
        )
      ), '') AS BLOB))
      WHERE path = 'MEMORY.md';

      INSERT INTO project_memory_legacy_imports (item_id, project_id, path, imported_at)
      SELECT id, project_id, printf('legacy-memory-%04d.md', CAST((ordinal - 1) / 20 AS INTEGER) + 1), updated_at
      FROM (
        SELECT
          id,
          project_id,
          updated_at,
          ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY generation, created_at, id) AS ordinal
        FROM project_memory_items
        WHERE status = 'active'
      );
    `
  },
  {
    version: 10,
    sql: `
      CREATE TABLE project_cruise_settings (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'quiet')),
        confirmed_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE project_cruise_state (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        last_status TEXT NOT NULL DEFAULT 'disabled' CHECK (last_status IN (
          'disabled', 'idle', 'waiting', 'running', 'preempting', 'succeeded',
          'no-change', 'cancelled', 'failed', 'deferred'
        )),
        last_started_at TEXT,
        last_completed_at TEXT,
        next_eligible_at TEXT,
        session_run_count INTEGER NOT NULL DEFAULT 0 CHECK (session_run_count >= 0)
      );

      CREATE TABLE project_cruise_task_state (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        task_version INTEGER NOT NULL CHECK (task_version >= 1),
        last_source_fingerprint TEXT,
        last_status TEXT NOT NULL CHECK (last_status IN (
          'disabled', 'idle', 'waiting', 'running', 'preempting', 'succeeded',
          'no-change', 'cancelled', 'failed', 'deferred'
        )),
        last_started_at TEXT,
        last_completed_at TEXT,
        PRIMARY KEY (project_id, task_id)
      );

      INSERT INTO project_cruise_settings (project_id, mode, updated_at)
      SELECT id, 'off', updated_at FROM projects;

      INSERT INTO project_cruise_state (project_id, last_status, session_run_count)
      SELECT id, 'disabled', 0 FROM projects;
    `
  },
  {
    version: 11,
    sql: `
      ALTER TABLE project_cruise_settings
      ADD COLUMN interval_minutes INTEGER NOT NULL DEFAULT 5
      CHECK (interval_minutes >= 1);
    `
  },
  {
    version: 12,
    sql: `
      CREATE TABLE review_reports (
        id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        source_json TEXT NOT NULL,
        provenance_json TEXT,
        invocation_id TEXT UNIQUE,
        PRIMARY KEY (project_id, id)
      );
      CREATE INDEX review_reports_by_project ON review_reports(project_id, created_at DESC, id DESC);
      CREATE TABLE review_journal_imports (
        invocation_id TEXT PRIMARY KEY,
        report_id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE
      );
    `
  },
  {
    version: 13,
    sql: `
      CREATE TABLE story_graphs (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('characters', 'plot')),
        enabled INTEGER NOT NULL DEFAULT 0,
        graph_json TEXT,
        PRIMARY KEY (project_id, kind)
      );
      CREATE TABLE reader_state (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        state_json TEXT NOT NULL
      );
    `
  },
  {
    version: 14,
    sql: `
      ALTER TABLE runtime_audit_events ADD COLUMN cache_read_tokens INTEGER;
      ALTER TABLE runtime_audit_events ADD COLUMN cache_write_tokens INTEGER;
      ALTER TABLE runtime_audit_events ADD COLUMN reasoning_tokens INTEGER;
      ALTER TABLE runtime_audit_events ADD COLUMN provider_requests INTEGER;
      ALTER TABLE runtime_audit_events ADD COLUMN request_kind TEXT;
      ALTER TABLE runtime_audit_events ADD COLUMN first_content_ms INTEGER;

      CREATE INDEX runtime_model_requests ON runtime_audit_events(occurred_at)
        WHERE event_type = 'provider/completed';

      CREATE VIEW model_usage_daily AS
      SELECT date(occurred_at, 'localtime') AS day, project_id, task_id, provider, model, request_kind,
        count(*) AS requests, sum(provider_requests) AS attempts, sum(retry_count) AS retries,
        sum(status = 'failed') AS failed, sum(status = 'cancelled') AS cancelled,
        count(*) - count(total_tokens) AS missing_usage,
        sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
        sum(total_tokens) AS total_tokens, sum(cache_read_tokens) AS cache_read_tokens,
        sum(cache_write_tokens) AS cache_write_tokens, sum(reasoning_tokens) AS reasoning_tokens,
        round(avg(first_content_ms)) AS avg_first_content_ms, round(avg(duration_ms)) AS avg_duration_ms
      FROM runtime_audit_events WHERE event_type = 'provider/completed'
      GROUP BY day, project_id, task_id, provider, model, request_kind;

      CREATE VIEW model_context_items AS
      SELECT e.invocation_id, json_extract(e.payload_json, '$.requestId') AS request_id,
        m.key AS position, json_extract(m.value, '$.role') AS role,
        CASE WHEN json_extract(m.value, '$.role') = 'tool' THEN json_extract(m.value, '$.toolName')
             WHEN json_valid(json_extract(m.value, '$.content[0].text'))
             THEN json_extract(json_extract(m.value, '$.content[0].text'), '$.contextKind')
        END AS source,
        length(CAST(json_extract(m.value, '$.content') AS BLOB)) AS content_bytes
      FROM runtime_journal_events e, json_each(e.payload_json, '$.messages') m
      WHERE e.type = 'provider/requested';
    `
  },
  {
    version: 15,
    sql: `
      CREATE TABLE writing_activity (
        day TEXT NOT NULL,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        baseline TEXT,
        score REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (day, document_id)
      );
      CREATE INDEX writing_open_days ON writing_activity(day) WHERE baseline IS NOT NULL;
    `
  },
  {
    version: 16,
    sql: `
      ALTER TABLE projects ADD COLUMN deleted_at TEXT;

      DROP TRIGGER project_memory_root_no_delete;
      CREATE TRIGGER project_memory_root_no_delete
      BEFORE DELETE ON project_memory_files
      WHEN OLD.path = 'MEMORY.md' AND EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id)
      BEGIN
        SELECT RAISE(ABORT, '不得删除 MEMORY.md');
      END;

      CREATE TABLE writing_activity_v16 (
        day TEXT NOT NULL,
        document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
        baseline TEXT,
        score REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (day, document_id)
      );
      INSERT INTO writing_activity_v16 SELECT day, document_id, baseline, score FROM writing_activity;
      DROP TABLE writing_activity;
      ALTER TABLE writing_activity_v16 RENAME TO writing_activity;
      CREATE INDEX writing_open_days ON writing_activity(day) WHERE baseline IS NOT NULL;
    `
  },
  {
    version: 17,
    sql: `ALTER TABLE project_memory_files ADD COLUMN claims_json TEXT;`
  },
  {
    version: 18,
    sql: `ALTER TABLE project_cruise_task_state ADD COLUMN baseline_json TEXT;`
  },
  {
    version: 24,
    sql: `
      ${historySql}
      CREATE TABLE author_profiles(project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE library_books (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        version TEXT NOT NULL, fingerprint TEXT NOT NULL, metadata TEXT NOT NULL, paragraphs TEXT NOT NULL,
        UNIQUE(project_id, fingerprint));
      CREATE TABLE library_vectors(book_id TEXT PRIMARY KEY REFERENCES library_books(id) ON DELETE CASCADE,
        version TEXT NOT NULL, model TEXT NOT NULL, vectors BLOB NOT NULL);
      CREATE TABLE character_reports(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL, report_json TEXT NOT NULL);
      CREATE INDEX character_reports_history ON character_reports(project_id,created_at DESC);
    `
  },
  {
    version: 25,
    sql: `CREATE TABLE semantic_settings (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      provider TEXT NOT NULL, pending TEXT
    );`
  },
  {
    version: 26,
    sql: `
      ALTER TABLE semantic_settings ADD COLUMN chat INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE library_books ADD COLUMN paragraph_times TEXT;
      ALTER TABLE library_books ADD COLUMN modified_at TEXT;
      CREATE TRIGGER memory_content_time AFTER UPDATE OF content ON project_memory_files
        WHEN old.content=new.content AND old.status=new.status AND old.claims_json IS new.claims_json BEGIN
          UPDATE project_memory_files SET updated_at=old.updated_at WHERE project_id=new.project_id AND path=new.path;
      END;
      CREATE TRIGGER library_insert_time AFTER INSERT ON library_books BEGIN
        UPDATE library_books SET modified_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=new.id;
      END;
      CREATE TRIGGER library_update_time AFTER UPDATE OF version ON library_books BEGIN
        UPDATE library_books SET modified_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=new.id;
      END;
      CREATE TABLE chat_views(project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE chat_turns(seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        id TEXT UNIQUE NOT NULL, state TEXT NOT NULL);
      CREATE INDEX chat_order ON chat_turns(project_id,seq);
      CREATE TABLE chat_index(row_id INTEGER PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
        id TEXT NOT NULL UNIQUE, role TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX chat_lookup ON chat_index(turn_id,role);
      CREATE VIRTUAL TABLE chat_terms USING fts5(pairs,content='',contentless_delete=1,detail=none);
      CREATE TRIGGER chat_unindex AFTER DELETE ON chat_index BEGIN
        DELETE FROM chat_terms WHERE rowid=old.rowid;
      END;
      CREATE TABLE chat_traces(turn_id TEXT NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL, call_id TEXT NOT NULL, payload BLOB NOT NULL, PRIMARY KEY(turn_id,attempt,call_id));
      CREATE TABLE chat_documents(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        document_id TEXT NOT NULL, revision INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY(project_id,document_id,revision));
      CREATE TABLE chat_edits(document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL, at TEXT NOT NULL, delta TEXT NOT NULL, PRIMARY KEY(document_id,revision));
    `
  }
];
