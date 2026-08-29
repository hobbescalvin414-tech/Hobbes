import { describe, expect, it } from "vitest";
import { AgentCore } from "../src/agent/AgentCore";
import { MockModel } from "../src/agent/mockModel";
import { createTools } from "../src/agent/tools";
import { StuckService } from "../src/app/stuckService";
import { MemoryStore } from "../src/storage/MemoryStore";

describe("StuckService", () => {
  it("does not persist a draft until the author confirms it", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const originalContent = structuredClone(document.content);
    const service = new StuckService(store, new AgentCore(new MockModel(), createTools()));

    const question = await service.start({
      documentId: document.id,
      from: 1,
      to: 6,
      quote: "从这里开始"
    });
    const draft = await service.reply(question.sessionId, "先明确人物为什么不愿意离开");

    expect(draft.draft.text).toContain("人物为什么不愿意离开");
    expect(store.listAnnotations(document.id)).toEqual([]);
    expect(store.getDocument(document.id)?.content).toEqual(originalContent);

    const intent = service.save(question.sessionId);

    expect(intent.kind).toBe("author-intent");
    expect(store.listAnnotations(document.id)).toHaveLength(1);
    expect(store.getDocument(document.id)?.content).toEqual(originalContent);
  });

  it("rejects a draft after the manuscript revision changes", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const service = new StuckService(store, new AgentCore(new MockModel(), createTools()));
    const question = await service.start({
      documentId: document.id,
      from: 1,
      to: 6,
      quote: "从这里开始"
    });
    const draft = await service.reply(question.sessionId, "保留这个停顿");

    store.saveDocument(document.id, document.content, document.revision);

    expect(() => service.save(draft.sessionId)).toThrow("Document changed");
    expect(store.listAnnotations(document.id)).toEqual([]);
  });
});
