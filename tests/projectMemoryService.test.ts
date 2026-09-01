import { describe, expect, it } from "vitest";
import { ProjectMemoryService } from "../src/app/projectMemory";
import { EMPTY_MEMORY_INDEX } from "../src/domain/memoryFiles";
import { MemoryStore } from "../src/storage/MemoryStore";

describe("ProjectMemoryService", () => {
  it("clears topic files atomically while preserving MEMORY.md", () => {
    const store = new MemoryStore();
    const projectId = store.openProject().project.id;
    const initial = store.getMemoryDirectory(projectId);
    const index = initial.files.find((file) => file.path === "MEMORY.md")!;
    store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: initial.generation,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: index.revision, content: "# Project Memory\n\n- [Plot](plot.md)\n" },
        { operation: "create", path: "plot.md", content: "# Plot\n\nA remembered observation.\n" }
      ]
    });

    const before = store.getMemoryDirectory(projectId);
    const cleared = new ProjectMemoryService(store).clear(
      projectId,
      before.generation,
      before.files.map(({ path, revision }) => ({ path, revision }))
    );

    expect(cleared.files).toEqual([
      expect.objectContaining({ path: "MEMORY.md", content: EMPTY_MEMORY_INDEX })
    ]);
    expect(store.getProject(projectId).documents).toHaveLength(1);
    expect(store.getProject(projectId).annotations).toEqual([]);
  });

  it("rejects a stale clear without changing Memory", () => {
    const store = new MemoryStore();
    const projectId = store.openProject().project.id;
    const service = new ProjectMemoryService(store);
    const before = service.get(projectId);

    expect(() => service.clear(
      projectId,
      before.generation - 1,
      before.files.map(({ path, revision }) => ({ path, revision }))
    )).toThrow("changed");
    expect(service.get(projectId)).toEqual(before);
  });

  it("rejects clear when a file changed without changing the directory generation", () => {
    const store = new MemoryStore();
    const projectId = store.openProject().project.id;
    const service = new ProjectMemoryService(store);
    const before = service.get(projectId);
    const index = before.files[0];
    store.commitMemoryChanges({
      projectId,
      mode: "interactive",
      expectedGeneration: before.generation,
      changes: [{ operation: "update", path: index.path, expectedRevision: index.revision, content: "# Project Memory\n\nChanged.\n" }]
    });

    expect(() => service.clear(
      projectId,
      before.generation,
      before.files.map(({ path, revision }) => ({ path, revision }))
    )).toThrow("changed");
  });
});
