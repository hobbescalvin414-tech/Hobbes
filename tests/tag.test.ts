import { describe, expect, it } from "vitest";
import { TagService } from "../src/app/tagService";
import { MemoryStore } from "../src/storage/MemoryStore";

describe("TagService", () => {
  it("adds a selected-text tag without changing manuscript content", () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const before = structuredClone(document.content);
    const service = new TagService(store);

    const tag = service.add({
      documentId: document.id,
      text: "记住这里要慢下来",
      selection: { from: 1, to: 6, quote: "从这里开始" }
    });

    expect(tag.kind).toBe("author-note");
    expect(tag.anchor).toMatchObject({ from: 1, to: 6, quote: "从这里开始" });
    expect(store.getDocument(document.id)?.content).toEqual(before);
  });

  it("anchors a tag to the current selection", () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const service = new TagService(store);

    const tag = service.add({
      documentId: document.id,
      text: "以后补充环境声音",
      selection: { from: 1, to: 6, quote: "从这里开始" }
    });

    expect(tag.anchor.quote).toBe("从这里开始");
  });
});
