import {
  EMPTY_MEMORY_INDEX,
  MEMORY_INDEX_PATH,
  type MemoryDirectorySnapshot,
  type MemoryFileChange
} from "../domain/memoryFiles";
import type { Store } from "../storage/Store";

export class ProjectMemoryService {
  constructor(private readonly store: Store) {}

  get(projectId: string): MemoryDirectorySnapshot {
    return this.store.getMemoryDirectory(projectId);
  }

  clear(
    projectId: string,
    expectedGeneration: number,
    expectedFiles: readonly { path: string; revision: number }[]
  ): MemoryDirectorySnapshot {
    const directory = this.store.getMemoryDirectory(projectId);
    if (directory.generation !== expectedGeneration) throw new Error("Project Memory changed; reopen it before clearing");
    const currentVersions = directory.files.map(({ path, revision }) => ({ path, revision }));
    if (JSON.stringify(currentVersions) !== JSON.stringify([...expectedFiles])) {
      throw new Error("Project Memory changed; reopen it before clearing");
    }
    const index = directory.files.find((file) => file.path === MEMORY_INDEX_PATH);
    if (!index) throw new Error("Project Memory is missing MEMORY.md");
    const changes: MemoryFileChange[] = [
      { operation: "update", path: MEMORY_INDEX_PATH, expectedRevision: index.revision, content: EMPTY_MEMORY_INDEX },
      ...directory.files
        .filter((file) => file.path !== MEMORY_INDEX_PATH)
        .map((file): MemoryFileChange => ({ operation: "delete", path: file.path, expectedRevision: file.revision }))
    ];
    const result = this.store.commitMemoryChanges({
      projectId,
      mode: "author",
      kind: "clear",
      summary: "Clear Project Memory",
      expectedGeneration,
      changes
    });
    if (result.status === "conflict") throw new Error("Project Memory changed; reopen it before clearing");
    return this.store.getMemoryDirectory(projectId);
  }
}
