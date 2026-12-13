import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionJournalEvent } from "../src/runtime/types";
import { AgentRuntime, FakeProvider, toolCallEvents } from "../src/runtime";
import { readerContext, readerTask } from "../src/runtime/readerTask";
import { SqliteStore } from "../src/storage/SqliteStore";
import { migrations } from "../src/storage/migrations";

const paths: string[] = [];

afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function openStore(): { store: SqliteStore; path: string; projectId: string } {
  const folder = mkdtempSync(join(tmpdir(), "hobbes-runtime-store-"));
  paths.push(folder);
  const path = join(folder, "project.sqlite");
  const store = new SqliteStore(path, { seed: true });
  return { store, path, projectId: store.openProject().project.id };
}

function event(
  projectId: string,
  sequence: number,
  overrides: Partial<ExecutionJournalEvent> = {}
): ExecutionJournalEvent {
  return {
    eventId: `event-${sequence}`,
    invocationId: "invocation-1",
    sequence,
    version: 1,
    occurredAt: `2026-08-30T00:00:0${sequence}.000Z`,
    type: sequence === 1 ? "invocation/started" : "provider/requested",
    payload: sequence === 1 ? { projectId, taskId: "stuck-question", secretText: "content-bearing" } : { requestId: "request-1" },
    ...overrides
  };
}

describe("runtime persistence", () => {
  it("counts reported usage once across successful, truncated and unmetered requests", async () => {
    const { store, path, projectId } = openStore();
    const reply = toolCallEvents("finish", "save_reading_notes", { notes: "读完" });
    const usage = { inputTokens: 20, outputTokens: 8, totalTokens: 28, cacheReadTokens: 5, cacheWriteTokens: 2, reasoningTokens: 3 };
    const provider = new FakeProvider([
      reply.map(event => event.type === "usage" ? { ...event, usage } : event),
      reply.slice(0, -1),
      [{ type: "transport-error", error: { code: "provider-network", message: "offline", retryable: false } }]
    ]);
    const runtime = new AgentRuntime({ provider, tools: [], contextContributors: [readerContext], executionJournal: store, auditLog: store });
    const read = () => runtime.start(readerTask, { page: "雨落屋檐", notes: "" }, {
      projectId, currentDocumentId: "chapter", currentDocumentRevision: 1
    });
    const first = read();
    await first.result;
    const audit = await store.readAudit(first.invocationId);
    expect(audit.find(e => e.eventType === "provider/completed")).toMatchObject({
      ...usage, requestKind: "task", providerRequests: 1, status: "succeeded"
    });
    expect(audit.at(-1)).toMatchObject(usage);
    expect(JSON.stringify(audit)).not.toContain("雨落屋檐");
    await expect(read().result).rejects.toMatchObject({ code: "provider-contract", providerUsage: { totalTokens: 15 } });
    await expect(read().result).rejects.toMatchObject({ code: "provider-network" });
    store.close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare("SELECT * FROM model_usage_daily").get()).toMatchObject({
        requests: 3, attempts: 3, failed: 2, missing_usage: 1, total_tokens: 43, cache_read_tokens: 5, reasoning_tokens: 3
      });
      expect(db.prepare("SELECT source, content_bytes FROM model_context_items WHERE source = '本页'").get())
        .toMatchObject({ source: "本页", content_bytes: expect.any(Number) });
    } finally { db.close(); }
  });

  it("persists ordered journal events and treats event IDs as idempotency keys", async () => {
    const { store, path, projectId } = openStore();
    const first = event(projectId, 1);
    await store.append(first);
    await store.append(first);
    await store.append(event(projectId, 2));

    expect(await store.read("invocation-1")).toEqual([first, event(projectId, 2)]);
    await expect(store.append({ ...first, type: "context/added" })).rejects.toThrow("ID collision");
    await expect(store.append(event(projectId, 4))).rejects.toThrow("follow 2");
    await expect(store.append(event(projectId, 1, {
      eventId: "missing-start-event",
      invocationId: "missing-start",
      type: "provider/requested"
    })))
      .rejects.toThrow("first journal event");
    store.close();
    const reopened = new SqliteStore(path);
    expect(await reopened.read("invocation-1")).toEqual([first, event(projectId, 2)]);
    reopened.close();
  });

  it("externalizes complete content with integrity metadata and deletes it with the journal", async () => {
    const { store, projectId } = openStore();
    await store.append(event(projectId, 1));
    const source = "很长的正文片段".repeat(2_000);
    const ref = await store.writeContent("invocation-1", source, { mediaType: "text/plain", storageClass: "session" });

    expect(ref.byteLength).toBe(Buffer.byteLength(source));
    expect(ref.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Buffer.from((await store.readContent(ref))!).toString("utf8")).toBe(source);

    await store.deleteJournal("invocation-1");
    expect(await store.read("invocation-1")).toEqual([]);
    expect(await store.readContent(ref)).toBeNull();
    store.close();
  });

  it("expires journals and their content without deleting durable audit metadata", async () => {
    const { store, projectId } = openStore();
    await store.append(event(projectId, 1));
    const ref = await store.writeContent("invocation-1", "temporary context");
    await store.appendAudit({
      eventId: "audit-retained",
      invocationId: "invocation-1",
      sequence: 1,
      projectId,
      taskId: "stuck-question",
      taskVersion: "1",
      eventType: "invocation/completed",
      occurredAt: "2026-08-30T00:00:02.000Z"
    });

    expect(await store.deleteExpiredJournals(new Date("2026-09-07T00:00:02.000Z"))).toBe(1);
    expect(await store.readContent(ref)).toBeNull();
    expect(await store.readAudit("invocation-1")).toHaveLength(1);
    store.close();
  });

  it("stores only the fixed content-free audit shape", async () => {
    const { store, path, projectId } = openStore();
    await store.appendAudit({
      eventId: "audit-1",
      invocationId: "invocation-1",
      sequence: 1,
      projectId,
      taskId: "stuck-question",
      taskVersion: "1",
      provider: "deepseek",
      model: "deepseek-chat",
      eventType: "invocation/completed",
      status: "succeeded",
      contentHash: "abc123",
      byteLength: 900,
      inputTokens: 120,
      outputTokens: 20,
      totalTokens: 140,
      occurredAt: "2026-08-30T00:00:01.000Z"
    });
    store.close();

    const database = new DatabaseSync(path);
    const columns = database.prepare("PRAGMA table_info(runtime_audit_events)").all() as unknown as Array<{ name: string }>;
    const serialized = JSON.stringify(database.prepare("SELECT * FROM runtime_audit_events").all());
    database.close();

    expect(columns.map((column) => column.name)).not.toEqual(expect.arrayContaining([
      "prompt", "payload_json", "arguments_json", "result_json", "model_text", "api_key"
    ]));
    expect(serialized).not.toContain("content-bearing");
  });

  it("orders audit events by invocation sequence when timestamps are equal", async () => {
    const { store, projectId } = openStore();
    const base = {
      invocationId: "invocation-1",
      projectId,
      taskId: "stuck-question",
      taskVersion: "1",
      eventType: "provider/requested",
      occurredAt: "2026-08-30T00:00:01.000Z"
    };
    await store.appendAudit({ ...base, eventId: "z-last-by-id", sequence: 1 });
    await store.appendAudit({ ...base, eventId: "a-first-by-id", sequence: 2 });
    await store.appendAudit({ ...base, eventId: "duplicate-sequence", sequence: 2 });

    expect((await store.readAudit("invocation-1")).map((event) => event.sequence)).toEqual([1, 2]);
    store.close();
  });

  it("upgrades a V5 database additively and leaves existing manuscript data readable", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-runtime-migration-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const database = new DatabaseSync(path);
    for (const migration of migrations.filter((item) => item.version <= 5)) {
      database.exec("BEGIN IMMEDIATE;");
      database.exec(migration.sql);
      database.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, ?)").run(migration.version, "now");
      database.exec(`PRAGMA user_version = ${migration.version}`);
      database.exec("COMMIT;");
    }
    database.prepare("INSERT INTO projects (id, title, created_at) VALUES ('project', 'P', 'now')").run();
    database.prepare(
      `INSERT INTO documents
       (id, project_id, kind, title, order_index, content_json, revision, updated_at)
       VALUES ('document', 'project', 'chapter', 'D', 0, ?, 7, 'now')`
    ).run(JSON.stringify({ schemaVersion: 1, value: { type: "doc", content: [] } }));
    database.close();

    const store = new SqliteStore(path);
    expect(store.getDocument("document")).toMatchObject({ projectId: "project", revision: 7 });
    store.close();

    const reopened = new DatabaseSync(path);
    expect(reopened.prepare("PRAGMA user_version").get()).toEqual({ user_version: 15 });
    expect(reopened.prepare("SELECT title, revision FROM documents WHERE id = 'document'").get())
      .toEqual({ title: "D", revision: 7 });
    reopened.close();
  });

  for (const startingVersion of [1, 3]) {
    it(`upgrades a V${startingVersion} database to V7 without changing manuscript rows`, () => {
      const folder = mkdtempSync(join(tmpdir(), `hobbes-runtime-migration-v${startingVersion}-`));
      paths.push(folder);
      const path = join(folder, "project.sqlite");
      const database = new DatabaseSync(path);
      for (const migration of migrations.filter((item) => item.version <= startingVersion)) {
        database.exec("BEGIN IMMEDIATE;");
        database.exec(migration.sql);
        database.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, ?)").run(migration.version, "now");
        database.exec(`PRAGMA user_version = ${migration.version}`);
        database.exec("COMMIT;");
      }
      database.prepare("INSERT INTO projects (id, title, created_at) VALUES ('legacy-project', 'Legacy', 'now')").run();
      database.prepare(
        `INSERT INTO documents
         (id, project_id, kind, title, order_index, content_json, revision, updated_at)
         VALUES ('legacy-document', 'legacy-project', 'chapter', 'Legacy Chapter', 0, ?, 9, 'now')`
      ).run(JSON.stringify({ schemaVersion: 1, value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "preserved" }] }] } }));
      database.close();

      const store = new SqliteStore(path);
      expect(store.getDocument("legacy-document")).toMatchObject({ title: "Legacy Chapter", revision: 9 });
      store.close();

      const reopened = new DatabaseSync(path);
      expect(reopened.prepare("PRAGMA user_version").get()).toEqual({ user_version: 15 });
      expect(reopened.prepare("SELECT content_json, revision FROM documents WHERE id = 'legacy-document'").get())
        .toEqual({
          content_json: JSON.stringify({ schemaVersion: 1, value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "preserved" }] }] } }),
          revision: 9
        });
      reopened.close();
    });
  }
});
