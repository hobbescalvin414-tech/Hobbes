import type { Document, DocumentContent, DocumentRecovery, SaveDocumentResult } from "../../domain/document";

export type SaveState = "saved" | "saving" | "error";
export type SaveStatus = { state: SaveState; error?: string };

type Entry = {
  projectId: string;
  revision: number;
  baseContent: DocumentContent;
  content: DocumentContent;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<void> | null;
};

export class DocumentSaveQueue {
  private readonly entries = new Map<string, Entry>();
  private disposed = false;

  constructor(
    private readonly save: (input: {
      id: string;
      content: DocumentContent;
      expectedRevision: number;
      baseContent: DocumentContent;
    }) => Promise<SaveDocumentResult | Document>,
    private readonly onSaved: (document: Document, latestContent: DocumentContent) => void,
    private readonly onState: (id: string, status: SaveStatus) => void,
    private readonly delayMs = 500,
    private readonly onRecovered: (recovery: DocumentRecovery, document: Document) => void = () => undefined
  ) {}

  track(document: Document): void {
    if (this.disposed) throw new Error("Save queue is disposed");
    const existing = this.entries.get(document.id);
    if (existing?.running || existing?.dirty) return;
    this.entries.set(document.id, {
      projectId: document.projectId,
      revision: document.revision,
      baseContent: document.content,
      content: document.content,
      dirty: false,
      timer: null,
      running: null
    });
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

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private async drain(id: string, entry: Entry): Promise<void> {
    try {
      while (entry.dirty) {
        entry.dirty = false;
        const content = entry.content;
        const expectedRevision = entry.revision;
        const rawResult = await this.save({ id, content, expectedRevision, baseContent: entry.baseContent });
        const result: SaveDocumentResult = "status" in rawResult ? rawResult : { status: "saved", document: rawResult };
        if (result.status === "recovered") {
          if (entry.dirty) continue;
          entry.revision = result.document.revision;
          entry.baseContent = result.document.content;
          if (!this.disposed) this.onRecovered(result.recovery, result.document);
          if (!this.disposed) this.onState(id, { state: "error", error: "Document divergent conflict; local recovery saved" });
          return;
        }
        const saved = result.document;
        // A compatible conflict can advance by more than one revision. The
        // service's success must still identify this exact submitted buffer.
        if (saved.id !== id || saved.projectId !== entry.projectId ||
            !Number.isInteger(saved.revision) || saved.revision < expectedRevision ||
            JSON.stringify(saved.content) !== JSON.stringify(content)) {
          throw new Error(`Invalid saved document response for ${id}`);
        }
        entry.revision = saved.revision;
        entry.baseContent = saved.content;
        if (!this.disposed) this.onSaved(saved, entry.content);
      }
      if (!this.disposed) this.onState(id, { state: "saved" });
    } catch (error) {
      entry.dirty = true;
      if (!this.disposed) this.onState(id, {
        state: "error",
        error: error instanceof Error ? error.message : "Document save failed"
      });
      throw error;
    }
  }

  private get(id: string): Entry {
    if (this.disposed) throw new Error("Save queue is disposed");
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Document is not tracked: ${id}`);
    return entry;
  }
}
