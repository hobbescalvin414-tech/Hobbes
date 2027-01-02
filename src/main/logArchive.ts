import { setImmediate } from "node:timers/promises";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DeveloperLogEvent, LogFilter } from "../domain/developerLog";

const pageSize = 100;

// Separate from the manuscript database so diagnostics cannot block its transactions.
export class LogArchive {
  private readonly db: DatabaseSync;
  private readonly pending: DeveloperLogEvent[] = [];
  private timer?: NodeJS.Timeout;
  private written = 0;
  failed = false;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, created INTEGER NOT NULL,
          source TEXT NOT NULL, issue INTEGER NOT NULL, run TEXT, data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS expiry ON events(created);
        CREATE INDEX IF NOT EXISTS project_events ON events(project,seq);
        CREATE INDEX IF NOT EXISTS run_events ON events(project,run,seq);`);
      this.prune();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private prune() {
    const limit = Date.now() - 90 * 86400000;
    this.db.prepare("DELETE FROM events WHERE created < ?").run(limit);
    this.db.exec("DELETE FROM events WHERE seq <= (SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET 150000)");
    // Reuse free pages. Remove oldest batches when large traces exceed the space budget.
    const used = this.db.prepare("SELECT (page_count-freelist_count)*page_size AS bytes FROM pragma_page_count, pragma_freelist_count, pragma_page_size");
    while (Number(used.get()?.bytes) > 256 * 1024 * 1024) {
      if (!this.db.prepare("DELETE FROM events WHERE seq IN (SELECT seq FROM events ORDER BY seq LIMIT 2000)").run().changes) break;
    }
  }

  enqueue(event: DeveloperLogEvent) {
    if (this.failed || !event.projectId || event.source === "reasoning") return;
    this.pending.push(event);
    if (this.pending.length >= 64) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), 400);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.length) return;
    try {
      this.db.exec("BEGIN");
      const insert = this.db.prepare("INSERT INTO events(project,created,source,issue,run,data) VALUES(?,?,?,?,?,?)");
      for (const event of this.pending) {
        insert.run(event.projectId!, Date.now(), event.source, Number(event.level !== "info"), event.invocationId ?? null, JSON.stringify(event));
      }
      this.written += this.pending.length;
      if (this.written >= 1000) {
        this.prune();
        this.written = 0;
      }
      this.db.exec("COMMIT");
    } catch {
      this.failed = true;
      try { if (this.db.isTransaction) this.db.exec("ROLLBACK"); } catch { /* storage unavailable */ }
    } finally {
      this.pending.length = 0;
    }
  }

  async page(project: string, filter: LogFilter) {
    this.flush();
    const where = ["project=?"];
    const args: (string | number)[] = [project];
    if (filter.source) { where.push("source=?"); args.push(filter.source); }
    if (filter.invocationId) { where.push("run=?"); args.push(filter.invocationId); }
    if (filter.issues) where.push("issue=1");
    // Limit work per turn so a rare search term cannot stall the editor on a large archive.
    const query = this.db.prepare(`SELECT seq,data FROM events WHERE ${where.join(" AND ")} AND seq<? ORDER BY seq DESC LIMIT ?`);
    const needle = filter.search?.toLowerCase();
    const size = needle ? 400 : pageSize+1;
    let cursor = filter.before ?? Number.MAX_SAFE_INTEGER;
    const rows: {seq:number;data:string}[] = [];
    for (;;) {
      const batch = query.all(...args,cursor,size);
      for (const row of batch) {
        cursor = Number(row.seq);
        const data = String(row.data);
        if (!needle || data.toLowerCase().includes(needle)) rows.push({seq:cursor,data});
        if (rows.length > pageSize) break;
      }
      if (rows.length > pageSize || batch.length < size) break;
      await setImmediate();
    }
    return {
      next: rows.length > pageSize ? Number(rows[pageSize-1].seq) : undefined,
      events: rows.slice(0,pageSize).map(row => JSON.parse(String(row.data)) as DeveloperLogEvent)
    };
  }

  remove(project: string) {
    this.flush();
    this.db.prepare("DELETE FROM events WHERE project=?").run(project);
  }

  close() {
    this.flush();
    this.db.close();
  }
}
