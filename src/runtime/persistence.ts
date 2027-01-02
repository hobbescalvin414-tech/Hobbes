import type { JsonValue } from "../shared/json";
import { createHash, randomUUID } from "node:crypto";
import type { ExecutionJournal } from "./types";

export const RUNTIME_JOURNAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

export type ContentRef = {
  id: string;
  invocationId: string;
  mediaType: string;
  byteLength: number;
  sha256: string;
  storageClass: "ephemeral" | "session";
};

export interface ContentReferenceStore {
  writeContent(
    invocationId: string,
    content: string | Uint8Array,
    options?: { mediaType?: string; storageClass?: ContentRef["storageClass"] }
  ): Promise<ContentRef>;
  readContent(ref: ContentRef): Promise<Uint8Array | null>;
}

export class MemoryContentReferenceStore implements ContentReferenceStore {
  private readonly values = new Map<string, { ref: ContentRef; content: Uint8Array }>();

  async writeContent(
    invocationId: string,
    content: string | Uint8Array,
    options: { mediaType?: string; storageClass?: ContentRef["storageClass"] } = {}
  ): Promise<ContentRef> {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : new Uint8Array(content);
    const ref: ContentRef = {
      id: randomUUID(),
      invocationId,
      mediaType: options.mediaType ?? "application/octet-stream",
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      storageClass: options.storageClass ?? "ephemeral"
    };
    this.values.set(ref.id, { ref, content: new Uint8Array(bytes) });
    return ref;
  }

  async readContent(ref: ContentRef): Promise<Uint8Array | null> {
    const found = this.values.get(ref.id);
    if (!found || found.ref.invocationId !== ref.invocationId || found.ref.sha256 !== ref.sha256) return null;
    return new Uint8Array(found.content);
  }
}

export type RuntimeAuditEvent = {
  eventId: string;
  invocationId: string;
  sequence: number;
  projectId: string;
  productSessionId?: string;
  taskId: string;
  taskVersion: string;
  provider?: string;
  model?: string;
  eventType: string;
  status?: string;
  requestId?: string;
  toolName?: string;
  terminalName?: string;
  contentHash?: string;
  byteLength?: number;
  tokenLength?: number;
  sourceRevision?: number;
  promptVersion?: string;
  schemaVersion?: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  providerRequests?: number;
  requestKind?: "task" | "finalize" | "compaction" | "folding";
  firstContentMs?: number;
  estimatedCostUsd?: number;
  retryCount?: number;
  compactionCount?: number;
  errorCode?: string;
  occurredAt: string;
};

export interface AuditLog {
  appendAudit(event: RuntimeAuditEvent): Promise<void>;
  readAudit(invocationId: string): Promise<readonly RuntimeAuditEvent[]>;
}

export type RuntimeTraceEvent = Omit<RuntimeAuditEvent, "eventId"> & { diagnostics?: JsonValue };

export interface TraceSink {
  readonly detailed?: boolean;
  publish(event: RuntimeTraceEvent): void | Promise<void>;
}

export interface RuntimePersistence extends ExecutionJournal, ContentReferenceStore, AuditLog {
  deleteJournal(invocationId: string): Promise<void>;
  deleteExpiredJournals(now: Date): Promise<number>;
}
