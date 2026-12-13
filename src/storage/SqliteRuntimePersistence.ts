import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  RUNTIME_JOURNAL_RETENTION_MS,
  type ContentRef,
  type RuntimeAuditEvent,
  type RuntimePersistence
} from "../runtime/persistence";
import type { ExecutionJournalEvent } from "../runtime/types";

export class SqliteRuntimePersistence implements RuntimePersistence {
  constructor(private readonly database: DatabaseSync) {}

  async append(event: ExecutionJournalEvent): Promise<void> {
    const existing = this.database
      .prepare(
        `SELECT invocation_id, sequence, version, occurred_at, type, payload_json
         FROM runtime_journal_events WHERE event_id = ?`
      )
      .get(event.eventId) as {
        invocation_id: string;
        sequence: number;
        version: number;
        occurred_at: string;
        type: string;
        payload_json: string;
      } | undefined;
    if (existing) {
      if (
        existing.invocation_id !== event.invocationId ||
        existing.sequence !== event.sequence ||
        existing.version !== event.version ||
        existing.occurred_at !== event.occurredAt ||
        existing.type !== event.type ||
        existing.payload_json !== JSON.stringify(event.payload)
      ) {
        throw new Error("Journal event ID collision");
      }
      return;
    }
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const journal = this.database
        .prepare("SELECT invocation_id FROM runtime_journals WHERE invocation_id = ?")
        .get(event.invocationId);
      if (!journal) {
        const projectId = event.type === "invocation/started" && isRecord(event.payload)
          ? stringValue(event.payload.projectId)
          : undefined;
        if (!projectId) throw new Error("The first journal event must identify its project");
        this.assertProject(projectId);
        const createdAt = event.occurredAt;
        const createdAtMs = new Date(createdAt).getTime();
        if (!Number.isFinite(createdAtMs)) throw new Error("Journal event occurredAt is invalid");
        const expiresAt = new Date(createdAtMs + RUNTIME_JOURNAL_RETENTION_MS).toISOString();
        this.database.prepare(
          "INSERT INTO runtime_journals (invocation_id, project_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
        ).run(event.invocationId, projectId, createdAt, expiresAt);
      }

      const previous = this.database
        .prepare("SELECT MAX(sequence) AS sequence FROM runtime_journal_events WHERE invocation_id = ?")
        .get(event.invocationId) as { sequence: number | null };
      const expected = (previous.sequence ?? 0) + 1;
      if (event.sequence !== expected) throw new Error(`Journal sequence must follow ${expected - 1}`);
      this.database.prepare(
        `INSERT INTO runtime_journal_events
         (event_id, invocation_id, sequence, version, occurred_at, type, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        event.eventId,
        event.invocationId,
        event.sequence,
        event.version,
        event.occurredAt,
        event.type,
        JSON.stringify(event.payload)
      );
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  async read(invocationId: string): Promise<readonly ExecutionJournalEvent[]> {
    const rows = this.database.prepare(
      `SELECT event_id, invocation_id, sequence, version, occurred_at, type, payload_json
       FROM runtime_journal_events WHERE invocation_id = ? ORDER BY sequence`
    ).all(invocationId) as unknown as Array<{
      event_id: string;
      invocation_id: string;
      sequence: number;
      version: number;
      occurred_at: string;
      type: string;
      payload_json: string;
    }>;
    return rows.map((row) => ({
      eventId: row.event_id,
      invocationId: row.invocation_id,
      sequence: row.sequence,
      version: row.version,
      occurredAt: row.occurred_at,
      type: row.type,
      payload: JSON.parse(row.payload_json) as ExecutionJournalEvent["payload"]
    }));
  }

  async writeContent(
    invocationId: string,
    content: string | Uint8Array,
    options: { mediaType?: string; storageClass?: ContentRef["storageClass"] } = {}
  ): Promise<ContentRef> {
    this.assertJournal(invocationId);
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const ref: ContentRef = {
      id: randomUUID(),
      invocationId,
      mediaType: options.mediaType ?? "application/octet-stream",
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      storageClass: options.storageClass ?? "ephemeral"
    };
    this.database.prepare(
      `INSERT INTO runtime_content_refs
       (id, invocation_id, media_type, byte_length, sha256, storage_class, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      ref.id,
      ref.invocationId,
      ref.mediaType,
      ref.byteLength,
      ref.sha256,
      ref.storageClass,
      bytes,
      new Date().toISOString()
    );
    return ref;
  }

  async readContent(ref: ContentRef): Promise<Uint8Array | null> {
    const row = this.database.prepare(
      `SELECT content, media_type, byte_length, sha256, storage_class
       FROM runtime_content_refs WHERE id = ? AND invocation_id = ?`
    ).get(ref.id, ref.invocationId) as {
      content: Uint8Array;
      media_type: string;
      byte_length: number;
      sha256: string;
      storage_class: ContentRef["storageClass"];
    } | undefined;
    if (!row) return null;
    if (
      row.media_type !== ref.mediaType ||
      row.byte_length !== ref.byteLength ||
      row.sha256 !== ref.sha256 ||
      row.storage_class !== ref.storageClass
    ) {
      throw new Error("Content reference metadata mismatch");
    }
    const bytes = new Uint8Array(row.content);
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (bytes.byteLength !== ref.byteLength || hash !== ref.sha256) {
      throw new Error("Content reference integrity check failed");
    }
    return bytes;
  }

  async appendAudit(event: RuntimeAuditEvent): Promise<void> {
    this.assertProject(event.projectId);
    this.database.prepare(
      `INSERT OR IGNORE INTO runtime_audit_events (
        event_id, invocation_id, sequence, project_id, product_session_id, task_id, task_version,
        provider, model, event_type, status, request_id, tool_name, terminal_name,
        content_hash, byte_length, token_length, source_revision, prompt_version,
        schema_version, duration_ms, input_tokens, output_tokens, total_tokens,
        estimated_cost_usd, retry_count, compaction_count, error_code, occurred_at,
        cache_read_tokens, cache_write_tokens, reasoning_tokens, provider_requests, request_kind, first_content_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      event.eventId, event.invocationId, event.sequence, event.projectId, event.productSessionId ?? null,
      event.taskId, event.taskVersion, event.provider ?? null, event.model ?? null,
      event.eventType, event.status ?? null, event.requestId ?? null, event.toolName ?? null,
      event.terminalName ?? null, event.contentHash ?? null, event.byteLength ?? null,
      event.tokenLength ?? null, event.sourceRevision ?? null, event.promptVersion ?? null,
      event.schemaVersion ?? null, event.durationMs ?? null, event.inputTokens ?? null,
      event.outputTokens ?? null, event.totalTokens ?? null, event.estimatedCostUsd ?? null,
      event.retryCount ?? null, event.compactionCount ?? null, event.errorCode ?? null,
      event.occurredAt, event.cacheReadTokens ?? null, event.cacheWriteTokens ?? null,
      event.reasoningTokens ?? null, event.providerRequests ?? null, event.requestKind ?? null, event.firstContentMs ?? null
    );
  }

  async readAudit(invocationId: string): Promise<readonly RuntimeAuditEvent[]> {
    const rows = this.database.prepare(
      "SELECT * FROM runtime_audit_events WHERE invocation_id = ? ORDER BY sequence"
    ).all(invocationId) as unknown as Array<Record<string, string | number | null>>;
    return rows.map((row) => compact({
      eventId: row.event_id as string,
      invocationId: row.invocation_id as string,
      sequence: row.sequence as number,
      projectId: row.project_id as string,
      productSessionId: row.product_session_id as string | null,
      taskId: row.task_id as string,
      taskVersion: row.task_version as string,
      provider: row.provider as string | null,
      model: row.model as string | null,
      eventType: row.event_type as string,
      status: row.status as string | null,
      requestId: row.request_id as string | null,
      toolName: row.tool_name as string | null,
      terminalName: row.terminal_name as string | null,
      contentHash: row.content_hash as string | null,
      byteLength: row.byte_length as number | null,
      tokenLength: row.token_length as number | null,
      sourceRevision: row.source_revision as number | null,
      promptVersion: row.prompt_version as string | null,
      schemaVersion: row.schema_version as string | null,
      durationMs: row.duration_ms as number | null,
      inputTokens: row.input_tokens as number | null,
      outputTokens: row.output_tokens as number | null,
      totalTokens: row.total_tokens as number | null,
      cacheReadTokens: row.cache_read_tokens as number | null,
      cacheWriteTokens: row.cache_write_tokens as number | null,
      reasoningTokens: row.reasoning_tokens as number | null,
      providerRequests: row.provider_requests as number | null,
      requestKind: row.request_kind as RuntimeAuditEvent["requestKind"] | null,
      firstContentMs: row.first_content_ms as number | null,
      estimatedCostUsd: row.estimated_cost_usd as number | null,
      retryCount: row.retry_count as number | null,
      compactionCount: row.compaction_count as number | null,
      errorCode: row.error_code as string | null,
      occurredAt: row.occurred_at as string
    })) as RuntimeAuditEvent[];
  }

  async deleteJournal(invocationId: string): Promise<void> {
    this.database.prepare("DELETE FROM runtime_journals WHERE invocation_id = ?").run(invocationId);
  }

  async deleteExpiredJournals(now: Date): Promise<number> {
    return Number(this.database.prepare("DELETE FROM runtime_journals WHERE expires_at <= ?").run(now.toISOString()).changes);
  }

  private assertProject(projectId: string): void {
    const found = this.database.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId);
    if (!found) throw new Error("Project not found");
  }

  private assertJournal(invocationId: string): void {
    const found = this.database.prepare("SELECT 1 FROM runtime_journals WHERE invocation_id = ?").get(invocationId);
    if (!found) throw new Error("Runtime journal not found");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null)) as Partial<T>;
}
