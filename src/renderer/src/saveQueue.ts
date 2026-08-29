import type { Document, DocumentContent } from "../../domain/document";

export type SaveState = "saved" | "saving" | "error";
export type SaveStatus = { state: SaveState; error?: string };

type Entry = {
  revision: number;
  content: DocumentContent;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<void> | null;
};

export class DocumentSaveQueue {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly save: (input: {
      id: string;
      content: DocumentContent;
      expectedRevision: number;
    }) => Promise<Document>,
    private readonly onSaved: (document: Document, latestContent: DocumentContent) => void,
    private readonly onState: (id: string, status: SaveStatus) => void,
    private readonly delayMs = 500
  ) {}

  track(document: Document): void {
    if (!this.entries.has(document.id)) {
      this.entries.set(document.id, {
        revision: document.revision,
        content: document.content,
        dirty: false,
        timer: null,
        running: null
      });
    }
  }

  change(id: string, content: DocumentContent): void {
    const entry = this.get(id);
    entry.content = content;
    entry.dirty = true;
    this.onState(id, { state: "saving" });
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.flush(id).catch(() => undefined);
    }, this.delayMs);
  }

  async flush(id: string): Promise<void> {
    const entry = this.get(id);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.running) return entry.running;
    if (!entry.dirty) return;

    entry.running = this.drain(id, entry);
    try {
      await entry.running;
    } finally {
      entry.running = null;
    }
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.flush(id)));
  }

  private async drain(id: string, entry: Entry): Promise<void> {
    try {
      while (entry.dirty) {
        entry.dirty = false;
        const content = entry.content;
        const expectedRevision = entry.revision;
        const saved = await this.save({ id, content, expectedRevision });
        if (saved.revision !== expectedRevision + 1) {
          throw new Error(
            `Invalid saved revision for ${id}: expected ${expectedRevision + 1}, received ${saved.revision}`
          );
        }
        entry.revision = saved.revision;
        this.onSaved(saved, entry.content);
      }
      this.onState(id, { state: "saved" });
    } catch (error) {
      entry.dirty = true;
      this.onState(id, {
        state: "error",
        error: error instanceof Error ? error.message : "Document save failed"
      });
      throw error;
    }
  }

  private get(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Document is not tracked: ${id}`);
    return entry;
  }
}
