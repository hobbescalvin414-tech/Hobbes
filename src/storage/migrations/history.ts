export const historySql = `
  CREATE TABLE writing_batches (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    first_seq INTEGER NOT NULL,
    last_seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    source TEXT NOT NULL,
    checkpoint TEXT,
    edits TEXT NOT NULL,
    gap INTEGER NOT NULL DEFAULT 0,
    sealed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(project_id, first_seq),
    UNIQUE(project_id, batch_id)
  );
  CREATE INDEX writing_pending ON writing_batches(project_id, sealed, first_seq);
  CREATE INDEX writing_replay ON writing_batches(project_id, document_id, first_seq);
  CREATE TABLE writing_groups (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    summary TEXT NOT NULL,
    strokes TEXT NOT NULL,
    PRIMARY KEY(project_id, seq)
  );
  CREATE INDEX writing_by_document ON writing_groups(project_id, document_id, seq);
  CREATE TABLE writing_sessions (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    started INTEGER NOT NULL,
    ended INTEGER,
    interrupted INTEGER NOT NULL DEFAULT 0,
    summary TEXT,
    PRIMARY KEY(project_id, session_id, document_id)
  );
`;
