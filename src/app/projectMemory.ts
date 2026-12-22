import {
  EMPTY_MEMORY_INDEX,
  MEMORY_INDEX_PATH,
  type MemoryDirectorySnapshot,
  type MemoryFileChange
} from "../domain/memoryFiles";
import type { Store } from "../storage/Store";
import { MemoryEvidence } from "../runtime/memoryEvidence";

export class ProjectMemoryService {
  constructor(private readonly store: Store) {}

  get(projectId: string): MemoryDirectorySnapshot {
    const directory = this.store.getMemoryDirectory(projectId);
    if (!directory.files.some(file => file.claims?.length)) return directory;
    const snapshot = this.store.getProject(projectId);
    const inspect = new MemoryEvidence(snapshot).review(directory);
    const titles = new Map(snapshot.documents.map(doc => [doc.id, doc.title || "正文"]));
    for (const file of directory.files) {
      if (!file.claims?.length) continue;
      const { claims, review } = inspect(file.path);
      file.reviewNotes = claims.map(({ id, sources }) => ({
        id, reason: review.find(item => item.id === id)?.reason,
        sources: sources.map(source => {
          switch (source.kind) {
            case "paragraph": return (titles.get(source.documentId) ?? "已移出的章节") + " · 第 " + source.paragraph + " 段";
            case "story": return "故事信息";
            case "ending": return "截至当时的正文结尾";
            case "annotation": return "作者批注";
            case "memory": return source.path + "#" + source.id;
          }
        })
      }));
    }
    return directory;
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
