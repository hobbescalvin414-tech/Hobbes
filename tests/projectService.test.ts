import { describe, expect, it } from "vitest";
import { ProjectService } from "../src/app/projectService";
import { getDocumentText } from "../src/domain/document";
import { MemoryStore } from "../src/storage/MemoryStore";

describe("ProjectService", () => {
  it.each(["single", "chapters"] as const)("creates one empty %s manuscript atomically", (template) => {
    const store = new MemoryStore([]);
    const service = new ProjectService(store);

    const created = service.create(template);

    expect(created.project).toMatchObject({ title: "未命名项目", manuscriptMode: template, structureRevision: 1 });
    expect(created.storyInfo).toMatchObject({ title: "", description: "", revision: 1 });
    expect(created.documents).toHaveLength(1);
    expect(created.documents[0].title).toBe("");
    expect(getDocumentText(created.documents[0].content)).toBe("");
    expect(created.memory).toEqual({
      generation: 1,
      files: [expect.objectContaining({ path: "MEMORY.md", content: "# Project Memory\n", revision: 1 })]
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
