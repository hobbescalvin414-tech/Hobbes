import {
  MEMORY_INDEX_PATH,
  legacyMemoryFiles,
  legacyMemoryIndex,
  memoryByteLength,
  memoryMetadata,
  validateMemoryDirectory,
  validateMemoryPath,
  type CommitMemoryChangesInput,
  type MemoryCommitResult,
  type MemoryDirectorySnapshot,
  type MemoryFile
} from "../domain/memoryFiles";
import type { LegacyProjectMemoryItem } from "../domain/legacyMemory";

export interface MemoryFileStore {
  getMemoryDirectory(projectId: string): MemoryDirectorySnapshot;
  commitMemoryChanges(input: CommitMemoryChangesInput): MemoryCommitResult;
}

type StoredMemoryFile = MemoryFile & { status: "active" | "deleted"; deletedAt?: string };

export class InMemoryMemoryFileStore implements MemoryFileStore {
  private readonly directories = new Map<string, { generation: number; files: Map<string, StoredMemoryFile> }>();

  deleteProject(projectId: string) {
    this.directories.delete(projectId);
  }

  initializeProject(
    projectId: string,
    source: readonly LegacyProjectMemoryItem[] | MemoryDirectorySnapshot = []
  ): void {
    if (this.directories.has(projectId)) return;
    if ("files" in source) {
      validateMemoryDirectory(source.files);
      if (!source.files.some((file) => file.path === MEMORY_INDEX_PATH)) throw new Error("项目 Memory 缺少 MEMORY.md");
      this.directories.set(projectId, {
        generation: source.generation,
        files: new Map(source.files.map((file) => [file.path, { ...structuredClone(file), status: "active" as const }]))
      });
      return;
    }
    const now = new Date().toISOString();
    const files = new Map<string, StoredMemoryFile>();
    const legacy = legacyMemoryFiles(source);
    const index = legacyMemoryIndex(legacy);
    files.set(MEMORY_INDEX_PATH, this.file(MEMORY_INDEX_PATH, index, now));
    for (const file of legacy) files.set(file.path, this.file(file.path, file.content, now));
    validateMemoryDirectory([...files.values()]);
    this.directories.set(projectId, { generation: 1, files });
  }

  getMemoryDirectory(projectId: string): MemoryDirectorySnapshot {
    const directory = this.directory(projectId);
    return {
      generation: directory.generation,
      files: [...directory.files.values()]
        .filter((file) => file.status === "active")
        .sort((left, right) => memoryPathOrder(left.path, right.path))
        .map((file) => structuredClone({
          path: file.path,
          content: file.content,
          ...(file.claims ? { claims: file.claims } : {}),
          name: file.name,
          description: file.description,
          type: file.type,
          byteLength: file.byteLength,
          revision: file.revision,
          createdAt: file.createdAt,
          updatedAt: file.updatedAt
        }))
    };
  }

  commitMemoryChanges(input: CommitMemoryChangesInput): MemoryCommitResult {
    const directory = this.directory(input.projectId);
    validateChanges(input);
    if (input.changes.length === 0) return { status: "committed", generation: directory.generation, changedFiles: [] };

    const structural = input.changes.some((change) => change.operation !== "update");
    const conflicts: Extract<MemoryCommitResult, { status: "conflict" }>["files"] = [];
    if (structural && directory.generation !== input.expectedGeneration) {
      conflicts.push({ path: MEMORY_INDEX_PATH, reason: "directory-changed" });
    }
    for (const change of input.changes) {
      const current = directory.files.get(change.path);
      if (change.operation === "create") {
        if (current?.status === "active") conflicts.push({ path: change.path, currentRevision: current.revision, reason: "file-created" });
      } else if (!current || current.status === "deleted") {
        conflicts.push({ path: change.path, expectedRevision: change.expectedRevision, reason: "file-deleted" });
      } else if (current.revision !== change.expectedRevision) {
        conflicts.push({ path: change.path, expectedRevision: change.expectedRevision, currentRevision: current.revision, reason: "content-changed" });
      }
    }
    if (conflicts.length > 0) return { status: "conflict", generation: directory.generation, files: dedupeConflicts(conflicts) };

    const now = new Date().toISOString();
    const nextFiles = new Map(
      [...directory.files.entries()].map(([path, file]) => [path, structuredClone(file)])
    );
    for (const change of input.changes) {
      const current = nextFiles.get(change.path);
      if (change.operation === "delete") {
        nextFiles.set(change.path, {
          ...current!,
          content: "",
          claims: undefined,
          name: undefined,
          description: undefined,
          type: undefined,
          byteLength: 0,
          status: "deleted",
          revision: current!.revision + 1,
          updatedAt: now,
          deletedAt: now
        });
      } else {
        const revision = current ? current.revision + 1 : 1;
        const metadata = memoryMetadata(change.content);
        nextFiles.set(change.path, {
          path: change.path,
          content: change.content,
          ...(change.claims ? { claims: structuredClone(change.claims) } : {}),
          ...metadata,
          byteLength: memoryByteLength(change.content),
          revision,
          status: "active",
          createdAt: current?.createdAt ?? now,
          updatedAt: now
        });
      }
    }
    validateMemoryDirectory([...nextFiles.values()].filter((file) => file.status === "active"));
    directory.files = nextFiles;
    if (structural) directory.generation += 1;
    return { status: "committed", generation: directory.generation, changedFiles: input.changes.map((change) => change.path) };
  }

  private file(path: string, content: string, now: string): StoredMemoryFile {
    return { path, content, byteLength: memoryByteLength(content), revision: 1, status: "active", createdAt: now, updatedAt: now };
  }

  private directory(projectId: string): { generation: number; files: Map<string, StoredMemoryFile> } {
    const directory = this.directories.get(projectId);
    if (!directory) throw new Error("未找到项目");
    return directory;
  }
}

export function validateChanges(input: CommitMemoryChangesInput): void {
  const paths = new Set<string>();
  for (const change of input.changes) {
    validateMemoryPath(change.path);
    if (paths.has(change.path)) throw new Error("一个 Memory 变更集中的每个路径只能出现一次");
    paths.add(change.path);
    if (change.operation === "delete" && change.path === MEMORY_INDEX_PATH) throw new Error("不得删除 MEMORY.md");
    if (change.operation !== "create" && (!Number.isInteger(change.expectedRevision) || change.expectedRevision < 1)) {
      throw new Error("Memory 文件版本必须是正整数");
    }
  }
  if (
    input.changes.some((change) => change.operation !== "update") &&
    !input.changes.some((change) => change.path === MEMORY_INDEX_PATH && change.operation === "update")
  ) {
    throw new Error("创建或删除主题文件时，必须在同一个变更集中更新 MEMORY.md");
  }
}

function dedupeConflicts(conflicts: Extract<MemoryCommitResult, { status: "conflict" }>["files"]): typeof conflicts {
  const seen = new Set<string>();
  return conflicts.filter((conflict) => {
    const key = `${conflict.path}:${conflict.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function memoryPathOrder(left: string, right: string): number {
  if (left === MEMORY_INDEX_PATH) return right === MEMORY_INDEX_PATH ? 0 : -1;
  if (right === MEMORY_INDEX_PATH) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}
