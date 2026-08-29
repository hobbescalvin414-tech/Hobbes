import { describe, expect, it } from "vitest";
import type { ProjectMemoryCandidate } from "../src/domain/memory";
import { buildMemoryDigest } from "../src/app/projectMemory";
import { MemoryStore } from "../src/storage/MemoryStore";

function setup() {
  const store = new MemoryStore();
  const opened = store.openProject();
  const document = opened.documents[0];
  const draft = {
    text: "结局延后揭示",
    anchor: { documentId: document.id, revision: document.revision, from: 1, to: 6, quote: "从这里开始" }
  };
  const candidate: ProjectMemoryCandidate = {
    topicKey: "ending-reveal",
    kind: "constraint",
    statement: "直到最后一节才揭示璇的结局。",
    certainty: "confirmed",
    authorQuote: "最后一节",
    sourceSessionId: "session-1",
    sourceDocumentId: document.id,
    sourceRevision: document.revision,
    expectedGeneration: 0
  };
  return { store, opened, document, draft, candidate };
}

describe("project memory", () => {
  it("keeps source and authority while superseding rather than overwriting", () => {
    const { store, opened, draft, candidate } = setup();
    const first = store.saveIntentWithMemory(opened.project.id, draft, candidate);

    expect(first.memoryUpdate?.item).toMatchObject({
      source: "stuck-author",
      certainty: "confirmed",
      status: "active",
      generation: 1
    });
    const corrected = store.correctProjectMemory(
      opened.project.id,
      first.memoryUpdate!.item.id,
      "结局改在倒数第二节揭示。",
      first.memory.generation
    );

    expect(corrected.items).toHaveLength(1);
    expect(corrected.items[0]).toMatchObject({
      statement: "结局改在倒数第二节揭示。",
      source: "author-correction",
      certainty: "confirmed",
      supersedesId: first.memoryUpdate?.item.id,
      generation: 2
    });
  });

  it("rejects stale generations atomically and isolates projects", () => {
    const { store, opened, draft, candidate } = setup();
    store.saveIntentWithMemory(opened.project.id, draft, candidate);
    const annotationCount = store.listAnnotations(draft.anchor.documentId).length;

    expect(() => store.saveIntentWithMemory(opened.project.id, draft, {
      ...candidate,
      statement: "过期候选",
      expectedGeneration: 0
    })).toThrow("memory changed");
    expect(store.listAnnotations(draft.anchor.documentId)).toHaveLength(annotationCount);
    expect(() => store.getProjectMemory("another-project")).toThrow("Project not found");
  });

  it("rejects a blank topic without superseding existing memory", () => {
    const { store, opened, draft, candidate } = setup();
    const first = store.saveIntentWithMemory(opened.project.id, draft, candidate);
    const annotationCount = store.listAnnotations(draft.anchor.documentId).length;

    expect(() => store.saveIntentWithMemory(opened.project.id, draft, {
      ...candidate,
      topicKey: "   ",
      statement: "另一条原话",
      authorQuote: "另一条原话",
      expectedGeneration: first.memory.generation
    })).toThrow("topic must not be empty");
    expect(store.getProjectMemory(opened.project.id).items).toEqual([
      expect.objectContaining({ id: first.memoryUpdate?.item.id, status: "active" })
    ]);
    expect(store.listAnnotations(draft.anchor.documentId)).toHaveLength(annotationCount);
  });

  it("supports undo, forget, and clear without touching author annotations", () => {
    const { store, opened, draft, candidate } = setup();
    const first = store.saveIntentWithMemory(opened.project.id, draft, candidate);
    const corrected = store.correctProjectMemory(
      opened.project.id,
      first.memoryUpdate!.item.id,
      "新的结局安排",
      first.memory.generation
    );
    const restored = store.undoProjectMemory(opened.project.id, corrected.items[0].id);
    expect(restored.items[0].statement).toBe(candidate.statement);

    const forgotten = store.forgetProjectMemory(opened.project.id, restored.items[0].id, restored.generation);
    expect(forgotten.items).toEqual([]);
    expect(store.listAnnotations(draft.anchor.documentId)).toHaveLength(1);

    const second = store.saveIntentWithMemory(opened.project.id, draft, {
      ...candidate,
      topicKey: "summer",
      statement: "开头保持永不结束的夏日。",
      expectedGeneration: forgotten.generation
    });
    const cleared = store.clearProjectMemory(opened.project.id, second.memory.generation);
    expect(cleared.items).toEqual([]);
    expect(store.listAnnotations(draft.anchor.documentId)).toHaveLength(2);
  });

  it("builds a deterministic digest with strict item and character bounds", () => {
    const now = new Date().toISOString();
    const items = Array.from({ length: 8 }, (_, index) => ({
      id: String(index),
      projectId: "project",
      topicKey: `topic-${7 - index}`,
      kind: "intent" as const,
      statement: "文字".repeat(100),
      certainty: "confirmed" as const,
      source: "author-correction" as const,
      status: "active" as const,
      generation: index,
      createdAt: now,
      updatedAt: now
    }));
    const digest = buildMemoryDigest({ generation: 8, items }, { maxItems: 3, maxCharacters: 120 });

    expect(digest.items).toHaveLength(1);
    expect(digest.items[0].topicKey).toBe("topic-0");
    expect(digest.items.reduce((sum, item) => sum + item.statement.length, 0)).toBeLessThanOrEqual(120);
  });
});
