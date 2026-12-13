import { describe, expect, it } from "vitest";
import { ProjectService } from "../src/app/projectService";
import { getDocumentText } from "../src/domain/document";
import { SqliteStore } from "../src/storage/SqliteStore";
import { MemoryStore } from "../src/storage/MemoryStore";

describe("ProjectService", () => {
  it.each(["memory", "sqlite"])("restores the full project and preserves activity after permanent deletion (%s)", kind => {
    const store = kind === "memory" ? new MemoryStore([]) : new SqliteStore(":memory:");
    const service = new ProjectService(store);
    const other = service.create("single", "另一部");
    const { project: { id }, documents } = service.create("chapters", "初稿");
    const doc = documents[0];
    const content = { schemaVersion: 1 as const, value: { type: "doc", content: [{ type: "text", text: "晴天" }] } };
    store.saveDocument(doc.id, content, doc.revision);
    store.saveDocumentRecovery(doc.id, doc.revision, content);
    expect(service.list().find(item => item.id === id)?.projectTitle).toBe("初稿");
    store.updateStoryInfo({ projectId: id, title: "书名", description: "故事", expectedRevision: 1 });
    expect(service.list().find(item => item.id === id)?.projectTitle).toBe("书名");
    service.rename(id, " 二稿 ");
    const before = store.getProject(id);
    expect(before.project.title).toBe("二稿");
    expect(before.storyInfo).toMatchObject({ title: "二稿", description: "故事", revision: 3 });
    expect(() => service.delete(id)).toThrow();
    service.trash(id);
    expect(service.lastOpened()).toBeNull();
    expect(service.list().map(p => p.id)).toEqual([other.project.id]);
    expect(service.trashed()).toEqual([expect.objectContaining({ id, projectTitle: "二稿" })]);
    expect(() => service.open(id)).toThrow();
    expect(store.getDocument(doc.id)).toBeNull();
    expect(() => store.saveDocument(doc.id, content, 2)).toThrow();
    service.restore(id);
    expect(service.open(id)).toEqual({ ...before, recoveryDocumentIds: [doc.id] });
    store.saveDocument(doc.id, { ...content, value: { type: "text", text: "雨后晴天" } }, 2);
    service.trash(id);
    service.delete(id);
    expect(service.trashed()).toEqual([]);
    expect(() => service.open(id)).toThrow();
    expect(store.getDocumentRecovery(doc.id)).toBeNull();
    expect(store.writingActivity()).toEqual([expect.objectContaining({ score: 4 })]);
    expect(store.getProject(other.project.id)).toEqual(other);
    if (store instanceof SqliteStore) store.close();
  });

  it.each(["single", "chapters"] as const)("creates one empty %s manuscript atomically", (template) => {
    const store = new MemoryStore([]);
    const service = new ProjectService(store);

    const created = service.create(template);

    expect(created.project).toMatchObject({ title: "未命名作品", manuscriptMode: template, structureRevision: 1 });
    expect(created.storyInfo).toMatchObject({ title: "", description: "", revision: 1 });
    expect(created.documents).toHaveLength(1);
    expect(created.documents[0].title).toBe("");
    expect(getDocumentText(created.documents[0].content)).toBe("");
    expect(created.memory).toEqual({
      generation: 1,
      files: [expect.objectContaining({ path: "MEMORY.md", content: "# 项目 Memory\n", revision: 1 })]
    });
    expect(store.getLastOpenedProjectId()).toBe(created.project.id);
  });

  it("opens an explicit project and records it as the device preference", () => {
    const store = new MemoryStore([]);
    const service = new ProjectService(store);
    const first = service.create("chapters", " First ");
    const second = service.create("single", "Second");

    expect(service.open(first.project.id).project.title).toBe("First");
    expect(store.getLastOpenedProjectId()).toBe(first.project.id);
    expect(service.open().project.id).toBe(first.project.id);
    expect(service.list().map((project) => project.id)).toEqual(expect.arrayContaining([second.project.id, first.project.id]));
  });
});
