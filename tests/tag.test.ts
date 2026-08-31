import { describe, expect, it } from "vitest";
import { TagService } from "../src/app/tagService";
import { MemoryStore } from "../src/storage/MemoryStore";

describe("TagService", () => {
  it("adds a selected-text tag without changing manuscript content", () => {
    const store = new MemoryStore();
    const initial = store.openProject().documents[0];
    const document = store.saveDocument(initial.id, manuscript(), initial.revision);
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
    const initial = store.openProject().documents[0];
    const document = store.saveDocument(initial.id, manuscript(), initial.revision);
    const service = new TagService(store);

    const tag = service.add({
      documentId: document.id,
      text: "以后补充环境声音",
      selection: { from: 1, to: 6, quote: "从这里开始" }
    });

    expect(tag.anchor.quote).toBe("从这里开始");
  });

  it("preserves an untrimmed selection while matching paragraph whitespace", () => {
    const store = new MemoryStore();
    const initial = store.openProject().documents[0];
    const document = store.saveDocument(initial.id, {
      schemaVersion: 1,
      value: { type: "doc", content: [
        { type: "paragraph", content: [{ type: "text", text: " 第一段" }] },
        { type: "paragraph", content: [{ type: "text", text: "第二段 " }] }
      ] }
    }, initial.revision);
    const tag = new TagService(store).add({
      documentId: document.id,
      text: "note",
      selection: { from: 1, to: 9, quote: " 第一段\n第二段 " }
    });

    expect(tag.anchor.quote).toBe(" 第一段\n第二段 ");
  });

  it("moves a deleted tag to trash and restores it", () => {
    const store = new MemoryStore();
    const initial = store.openProject().documents[0];
    const document = store.saveDocument(initial.id, manuscript(), initial.revision);
    const service = new TagService(store);
    const tag = service.add({
      documentId: document.id,
      text: "以后补充环境声音",
      selection: { from: 1, to: 6, quote: "从这里开始" }
    });

    service.delete(document.projectId, tag.id);

    expect(store.getProject(document.projectId).annotations).toEqual([]);
    expect(service.listTrash(document.projectId)).toEqual([
      expect.objectContaining({ id: tag.id, text: tag.text, deletedAt: expect.any(String) })
    ]);

    expect(service.restore(document.projectId, tag.id)).toMatchObject({ id: tag.id, text: tag.text });
    expect(store.getProject(document.projectId).annotations).toEqual([
      expect.objectContaining({ id: tag.id, text: tag.text })
    ]);
    expect(service.listTrash(document.projectId)).toEqual([]);
  });
});

function manuscript() {
  return {
    schemaVersion: 1 as const,
    value: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "从这里开始写你的故事。" }] }]
    }
  };
}
