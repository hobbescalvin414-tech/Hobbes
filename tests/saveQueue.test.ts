import { describe, expect, it, vi } from "vitest";
import type { Document, DocumentContent, SaveDocumentResult } from "../src/domain/document";
import { DocumentSaveQueue } from "../src/renderer/src/saveQueue";
import { DocumentService } from "../src/app/documentService";
import { MemoryStore } from "../src/storage/MemoryStore";

function content(text: string): DocumentContent {
  return { schemaVersion: 1, value: { type: "doc", content: [{ type: "text", text }] } };
}

function document(): Document {
  return {
    id: "chapter-1",
    projectId: "project-1",
    kind: "chapter",
    title: "第一章",
    order: 0,
    content: content("initial"),
    revision: 1,
    updatedAt: "2026-08-29T00:00:00.000Z"
  };
}

function success(document: Document): SaveDocumentResult {
  return { status: "saved", document };
}

describe("DocumentSaveQueue", () => {
  it("accepts a compatible conflict retry and uses its canonical revision for later saves", async () => {
    const store = new MemoryStore();
    const initial = store.openProject().documents[0];
    const service = new DocumentService(store);
    const saved = vi.fn();
    const queue = new DocumentSaveQueue(async (input) => service.save(input.id, input.content, input.expectedRevision, input.baseContent), saved, () => undefined, 60_000);
    queue.track(initial);
    store.saveDocument(initial.id, initial.content, initial.revision);
    queue.change(initial.id, content("compatible local edit"));

    await expect(queue.flushAll()).resolves.toBeUndefined();
    expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 3 }), content("compatible local edit"));
    queue.change(initial.id, content("next edit"));
    await queue.flushAll();
    expect(store.getDocument(initial.id)).toMatchObject({ revision: 4, content: content("next edit") });
    queue.dispose();
  });

  it("accepts an already-persisted identical buffer at a newer canonical revision", async () => {
    const store = new MemoryStore();
    const initial = store.openProject().documents[0];
    const service = new DocumentService(store);
    const queue = new DocumentSaveQueue(async (input) => service.save(input.id, input.content, input.expectedRevision, input.baseContent), () => undefined, () => undefined, 60_000);
    queue.track(initial);
    store.saveDocument(initial.id, content("intermediate"), initial.revision);
    store.saveDocument(initial.id, content("same edit"), initial.revision + 1);
    queue.change(initial.id, content("same edit"));
    await expect(queue.flushAll()).resolves.toBeUndefined();
    expect(store.getDocument(initial.id)?.revision).toBe(3);
    queue.dispose();
  });

  it.each([
    { id: "another-document" },
    { projectId: "another-project" },
    { content: content("different text") },
    { revision: 0 },
    { revision: 1.5 }
  ])("keeps edits pending when a successful response does not identify the saved buffer: %j", async (invalid) => {
    const saved = vi.fn();
    const save = vi.fn(async () => success({ ...document(), revision: 2, content: content("local"), ...invalid }));
    const queue = new DocumentSaveQueue(save, saved, () => undefined, 60_000);
    queue.track(document());
    queue.change("chapter-1", content("local"));
    await expect(queue.flushAll()).rejects.toThrow();
    expect(saved).not.toHaveBeenCalled();
    save.mockResolvedValue(success({ ...document(), revision: 2, content: content("local") }));
    await queue.flushAll();
    expect(saved).toHaveBeenCalledOnce();
    queue.dispose();
  });

  it("serializes saves and never lets an older response replace newer content", async () => {
    let releaseFirst: ((value: SaveDocumentResult) => void) | undefined;
    const calls: Array<{ content: DocumentContent; expectedRevision: number }> = [];
    const savedContent: DocumentContent[] = [];
    const save = vi.fn(({ content: next, expectedRevision }) => {
      calls.push({ content: next, expectedRevision });
      if (calls.length === 1) {
        return new Promise<SaveDocumentResult>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve(success({ ...document(), content: next, revision: expectedRevision + 1 }));
    });
    const queue = new DocumentSaveQueue(save, (_saved, latest) => savedContent.push(latest), () => undefined, 60_000);
    queue.track(document());
    queue.change("chapter-1", content("first"));
    const flushing = queue.flush("chapter-1");

    queue.change("chapter-1", content("second"));
    expect(save).toHaveBeenCalledTimes(1);
    releaseFirst?.(success({ ...document(), content: content("first"), revision: 2 }));
    await flushing;

    expect(calls).toEqual([
      { content: content("first"), expectedRevision: 1 },
      { content: content("second"), expectedRevision: 2 }
    ]);
    expect(savedContent.at(-1)).toEqual(content("second"));
  });

  it("flushes a pending debounced edit before a boundary action", async () => {
    const events: string[] = [];
    const save = vi.fn(async ({ content: next, expectedRevision }) => {
      events.push("save");
      return success({ ...document(), content: next, revision: expectedRevision + 1 });
    });
    const queue = new DocumentSaveQueue(save, () => undefined, () => undefined, 60_000);
    queue.track(document());
    queue.change("chapter-1", content("last input"));

    await queue.flushAll();
    events.push("start-stuck");

    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ expectedRevision: 1, content: content("last input") });
    expect(events).toEqual(["save", "start-stuck"]);
  });

  it("exposes revision conflicts and keeps the edit pending for retry", async () => {
    const states: string[] = [];
    const save = vi.fn().mockRejectedValueOnce(new Error("Document revision conflict"));
    const queue = new DocumentSaveQueue(save, () => undefined, (_id, status) => states.push(status.state), 60_000);
    queue.track(document());
    queue.change("chapter-1", content("local edit"));

    await expect(queue.flush("chapter-1")).rejects.toThrow("revision conflict");
    expect(states.at(-1)).toBe("error");
  });

  it("waits for the latest queued edit before allowing a window close", async () => {
    let releaseFirst: ((value: SaveDocumentResult) => void) | undefined;
    const writes: string[] = [];
    const save = vi.fn(({ content: next, expectedRevision }) => {
      const text = String((next.value as { content: Array<{ text: string }> }).content[0]?.text);
      writes.push(text);
      if (writes.length === 1) {
        return new Promise<SaveDocumentResult>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve(success({ ...document(), content: next, revision: expectedRevision + 1 }));
    });
    const queue = new DocumentSaveQueue(save, () => undefined, () => undefined, 60_000);
    queue.track(document());
    queue.change("chapter-1", content("first"));
    const closing = queue.flushAll().then(() => writes.push("close"));
    queue.change("chapter-1", content("last"));

    expect(writes).toEqual(["first"]);
    releaseFirst?.(success({ ...document(), content: content("first"), revision: 2 }));
    await closing;

    expect(writes).toEqual(["first", "last", "close"]);
  });

  it("refreshes a clean tracked document with its canonical reopened revision", async () => {
    const save = vi.fn(async ({ content: next, expectedRevision }) => success({ ...document(), content: next, revision: expectedRevision + 1 }));
    const queue = new DocumentSaveQueue(save, () => undefined, () => undefined, 60_000);
    queue.track(document());
    queue.track({ ...document(), revision: 9, content: content("reopened") });
    queue.change("chapter-1", content("new edit"));

    await queue.flush("chapter-1");

    expect(save).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 9 }));
  });

  it("cancels timers and ignores late callbacks after disposal", async () => {
    let release: ((value: SaveDocumentResult) => void) | undefined;
    const saved = vi.fn();
    const state = vi.fn();
    const queue = new DocumentSaveQueue(() => new Promise<SaveDocumentResult>((resolve) => { release = resolve; }), saved, state, 60_000);
    queue.track(document());
    queue.change("chapter-1", content("pending"));
    const flushing = queue.flush("chapter-1");
    queue.dispose();
    release?.(success({ ...document(), revision: 2, content: content("pending") }));
    await flushing;

    expect(saved).not.toHaveBeenCalled();
    expect(() => queue.change("chapter-1", content("late"))).toThrow("disposed");
  });

  it("allows navigation after a divergent buffer has been durably recovered", async () => {
    const state = vi.fn();
    const queue = new DocumentSaveQueue(async ({ content: local }) => ({
      status: "recovered",
      document: { ...document(), revision: 2, content: content("remote") },
      recovery: { documentId: "chapter-1", baseRevision: 1, content: local, updatedAt: "now" }
    }), () => undefined, state, 60_000);
    queue.track(document());
    queue.change("chapter-1", content("local"));

    await expect(queue.flushAll()).resolves.toBeUndefined();
    expect(state).toHaveBeenLastCalledWith("chapter-1", expect.objectContaining({ state: "error", error: expect.stringContaining("recovery") }));
  });

  it("updates recovery with edits made while the conflicting save is in flight", async () => {
    let releaseFirst: ((value: {
      status: "recovered";
      document: Document;
      recovery: { documentId: string; baseRevision: number; content: DocumentContent; updatedAt: string };
    }) => void) | undefined;
    const recovered: DocumentContent[] = [];
    const save = vi.fn(({ content: local }: { content: DocumentContent }): Promise<SaveDocumentResult> => {
      if (save.mock.calls.length === 1) {
        return new Promise((resolve) => { releaseFirst = resolve; });
      }
      return Promise.resolve({
        status: "recovered" as const,
        document: { ...document(), revision: 2, content: content("remote") },
        recovery: { documentId: "chapter-1", baseRevision: 1, content: local, updatedAt: "later" }
      });
    });
    const queue = new DocumentSaveQueue(
      save,
      () => undefined,
      () => undefined,
      60_000,
      (value) => recovered.push(value.content)
    );
    queue.track(document());
    queue.change("chapter-1", content("first"));
    const flushing = queue.flushAll();
    queue.change("chapter-1", content("latest"));

    releaseFirst?.({
      status: "recovered",
      document: { ...document(), revision: 2, content: content("remote") },
      recovery: { documentId: "chapter-1", baseRevision: 1, content: content("first"), updatedAt: "now" }
    });
    await flushing;

    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[0]).toMatchObject({
      content: content("latest"),
      expectedRevision: 1,
      baseContent: content("initial")
    });
    expect(recovered).toEqual([content("latest")]);
  });
});
