import {
  MEMORY_INDEX_PATH,
  isMemoryDirectoryEmpty,
  MEMORY_LIMITS,
  memoryByteLength,
  memoryMetadata,
  validateMemoryDirectory,
  validateMemoryPath,
  type CommitMemoryChangesInput,
  type MemoryCommitResult,
  type MemoryDirectorySnapshot,
  type MemoryFile,
  type MemoryFileChange,
  type MemoryMode
} from "../../domain/memoryFiles";

export type MemoryView = "base" | "latest" | "staged";

type StagedFile =
  | { operation: "write"; content: string }
  | { operation: "delete" };

export type MemoryConflictDecision =
  | { status: "conflict"; conflictCount: 1 | 2; retryAllowed: true; message: string }
  | { status: "conflict"; conflictCount: 3; retryAllowed: "important-only"; message: string }
  | { status: "deferred"; conflictCount: 4; retryAllowed: false; committed: false; message: string };

export type MemoryFailureDecision = {
  status: "failed";
  code: "memory-persistence-failed";
  retryAllowed: false;
  committed: false;
  message: string;
};

export class MemoryWorkspace {
  readonly projectId: string;
  readonly invocationId: string;
  readonly mode: MemoryMode;

  private readonly base: MemoryDirectorySnapshot;
  private latest: MemoryDirectorySnapshot | undefined;
  private readonly staged = new Map<string, StagedFile>();
  private readonly readPaths = new Set<string>();
  private readonly latestReadPaths = new Set<string>();
  private readonly conflictedPaths = new Set<string>();
  private directoryRead = false;
  private latestDirectoryRead = false;
  private conflicts = 0;
  private writesDisabled = false;

  constructor(input: {
    projectId: string;
    invocationId: string;
    mode: MemoryMode;
    base: MemoryDirectorySnapshot;
  }) {
    this.projectId = input.projectId;
    this.invocationId = input.invocationId;
    this.mode = input.mode;
    this.base = cloneDirectory(input.base);
    if (!fileMap(this.base).has(MEMORY_INDEX_PATH)) throw new Error("Project Memory is missing MEMORY.md");
  }

  list(): MemoryDirectorySnapshot {
    this.directoryRead = true;
    return this.stagedDirectory();
  }

  generation(view: MemoryView = "staged"): number {
    if (view === "latest") {
      if (!this.latest) throw new Error("The latest view is available only after a commit conflict");
      return this.latest.generation;
    }
    return this.base.generation;
  }

  hasStaged(path: string): boolean {
    return this.staged.has(path);
  }

  hasAnyStaged(): boolean {
    return this.staged.size > 0;
  }

  isEmpty(view: MemoryView = "staged"): boolean {
    if (view === "base") return isMemoryDirectoryEmpty(this.base);
    if (view === "latest") {
      if (!this.latest) throw new Error("The latest view is available only after a commit conflict");
      return isMemoryDirectoryEmpty(this.latest);
    }
    return isMemoryDirectoryEmpty(this.stagedDirectory());
  }

  read(path: string, view: MemoryView = "staged"): MemoryFile | null {
    validateMemoryPath(path);
    if (view === "latest") {
      if (!this.latest) throw new Error("The latest view is available only after a commit conflict");
      if (!this.conflictedPaths.has(path)) throw new Error("The latest view is limited to files reported by the last conflict");
      this.latestReadPaths.add(path);
      if (path === MEMORY_INDEX_PATH) this.latestDirectoryRead = true;
      return cloneFile(fileMap(this.latest).get(path));
    }
    this.readPaths.add(path);
    if (view === "base") return cloneFile(fileMap(this.base).get(path));
    const staged = this.staged.get(path);
    if (staged?.operation === "delete") return null;
    if (staged?.operation === "write") return stagedFile(path, staged.content, this.currentFile(path));
    return cloneFile(fileMap(this.base).get(path));
  }

  write(path: string, content: string): "create" | "replace" {
    this.assertWritable();
    validateMemoryPath(path);
    this.assertContentSize(path, content);
    const current = this.currentFile(path);
    this.assertReadBeforeWrite(path, !!current);
    const previous = this.staged.get(path);
    this.staged.set(path, { operation: "write", content });
    try {
      this.assertDirectoryLimits();
    } catch (error) {
      if (previous) this.staged.set(path, previous);
      else this.staged.delete(path);
      throw error;
    }
    return current ? "replace" : "create";
  }

  edit(path: string, edits: readonly { oldText: string; newText: string; replaceAll?: boolean }[]): string {
    this.assertWritable();
    validateMemoryPath(path);
    const current = this.currentFile(path);
    if (!current) throw new Error("Memory file does not exist");
    this.assertReadBeforeWrite(path, true);
    let content = current.content;
    for (const edit of edits) {
      if (!edit.oldText) throw new Error("Memory edit oldText must not be empty");
      const occurrences = countOccurrences(content, edit.oldText);
      if (occurrences === 0) throw new Error("Memory edit text was not found");
      if (!edit.replaceAll && occurrences !== 1) throw new Error("Memory edit text is not unique; use replaceAll or a larger exact match");
      content = edit.replaceAll ? content.split(edit.oldText).join(edit.newText) : content.replace(edit.oldText, edit.newText);
    }
    this.assertContentSize(path, content);
    const previous = this.staged.get(path);
    this.staged.set(path, { operation: "write", content });
    try {
      this.assertDirectoryLimits();
    } catch (error) {
      if (previous) this.staged.set(path, previous);
      else this.staged.delete(path);
      throw error;
    }
    return content;
  }

  delete(path: string): void {
    this.assertWritable();
    validateMemoryPath(path);
    if (path === MEMORY_INDEX_PATH) throw new Error("MEMORY.md cannot be deleted");
    const current = this.currentFile(path);
    if (!current) throw new Error("Memory file does not exist");
    this.assertReadBeforeWrite(path, true);
    this.staged.set(path, { operation: "delete" });
  }

  commitInput(): CommitMemoryChangesInput | null {
    this.assertWritable();
    if (this.staged.size === 0) return null;
    const changes = this.changes();
    if (changes.length === 0) return null;
    if (changes.some((change) => change.operation !== "update") && !changes.some((change) => change.path === MEMORY_INDEX_PATH)) {
      throw new Error("Creating or deleting a topic file must update MEMORY.md in the same commit");
    }
    return {
      projectId: this.projectId,
      invocationId: this.invocationId,
      mode: this.mode,
      expectedGeneration: this.latestDirectoryRead && this.latest ? this.latest.generation : this.base.generation,
      changes
    };
  }

  rejectCommit(result: Extract<MemoryCommitResult, { status: "conflict" }>, latest: MemoryDirectorySnapshot): MemoryConflictDecision {
    if (this.writesDisabled) throw new Error("Memory writes are disabled for this invocation");
    this.latest = cloneDirectory(latest);
    this.latestReadPaths.clear();
    this.conflictedPaths.clear();
    for (const conflict of result.files) this.conflictedPaths.add(conflict.path);
    this.latestDirectoryRead = false;
    this.conflicts += 1;
    if (this.conflicts >= 4) {
      this.writesDisabled = true;
      return {
        status: "deferred",
        conflictCount: 4,
        retryAllowed: false,
        committed: false,
        message: "Memory changed again. Your staged changes were not committed. Stop Memory work for this invocation and complete the primary task."
      };
    }
    if (this.conflicts === 3) {
      return {
        status: "conflict",
        conflictCount: 3,
        retryAllowed: "important-only",
        message: conflictMessage(result, "Retry once more only if this is durable, consequential knowledge that is difficult to recover. Otherwise stop Memory work and complete the primary task.")
      };
    }
    return {
      status: "conflict",
      conflictCount: this.conflicts as 1 | 2,
      retryAllowed: true,
      message: conflictMessage(result, "Read the base, latest, and staged versions, resolve them semantically, and retry.")
    };
  }

  failCommit(): MemoryFailureDecision {
    this.writesDisabled = true;
    return {
      status: "failed",
      code: "memory-persistence-failed",
      retryAllowed: false,
      committed: false,
      message: "Memory could not be saved. Keep the primary task result and do not retry Memory in this invocation."
    };
  }

  private changes(): MemoryFileChange[] {
    const base = fileMap(this.base);
    const latest = this.latest ? fileMap(this.latest) : undefined;
    return [...this.staged.entries()].sort(([left], [right]) => left.localeCompare(right)).flatMap(([path, staged]): MemoryFileChange[] => {
      const original = base.get(path);
      const expected = this.latestReadPaths.has(path) ? latest?.get(path) : original;
      if (staged.operation === "delete") {
        if (!expected && (!original || this.latestReadPaths.has(path))) return [];
        if (!expected) throw new Error(`Read the latest ${path} before retrying the delete`);
        return [{ operation: "delete", path, expectedRevision: expected.revision }];
      }
      const metadata = memoryMetadata(staged.content);
      if (!expected) return [{ operation: "create", path, content: staged.content, ...metadata }];
      if (expected.content === staged.content) return [];
      return [{ operation: "update", path, expectedRevision: expected.revision, content: staged.content, ...metadata }];
    });
  }

  private stagedDirectory(): MemoryDirectorySnapshot {
    const files = fileMap(this.base);
    for (const [path, staged] of this.staged) {
      if (staged.operation === "delete") files.delete(path);
      else files.set(path, stagedFile(path, staged.content, files.get(path)));
    }
    return { generation: this.base.generation, files: [...files.values()].sort((left, right) => left.path.localeCompare(right.path)) };
  }

  private currentFile(path: string): MemoryFile | undefined {
    const staged = this.staged.get(path);
    if (staged?.operation === "delete") return undefined;
    if (staged?.operation === "write") return stagedFile(path, staged.content, fileMap(this.base).get(path));
    return fileMap(this.base).get(path);
  }

  private assertReadBeforeWrite(path: string, exists: boolean): void {
    if (exists && !this.readPaths.has(path) && !this.latestReadPaths.has(path)) {
      throw new Error(`Read ${path} before changing it`);
    }
    if (!exists && !this.directoryRead && !this.latestDirectoryRead && !this.readPaths.has(path) && !this.latestReadPaths.has(path)) {
      throw new Error("List Memory files or read the missing path before creating it");
    }
  }

  private assertContentSize(path: string, content: string): void {
    const limit = path === MEMORY_INDEX_PATH ? MEMORY_LIMITS.indexBytes : MEMORY_LIMITS.topicBytes;
    if (memoryByteLength(content) > limit) throw new Error(`${path} exceeds the Memory file size limit`);
  }

  private assertDirectoryLimits(): void {
    validateMemoryDirectory(this.stagedDirectory().files);
  }

  private assertWritable(): void {
    if (this.writesDisabled) throw new Error("Memory writes are disabled for this invocation after repeated conflicts");
  }
}

export class MemoryWorkspaces {
  private readonly entries = new Map<string, MemoryWorkspace>();

  open(input: ConstructorParameters<typeof MemoryWorkspace>[0]): MemoryWorkspace {
    if (this.entries.has(input.invocationId)) throw new Error("Memory workspace already exists for this invocation");
    const workspace = new MemoryWorkspace(input);
    this.entries.set(input.invocationId, workspace);
    return workspace;
  }

  get(invocationId: string, projectId: string): MemoryWorkspace {
    const workspace = this.entries.get(invocationId);
    if (!workspace || workspace.projectId !== projectId) throw new Error("Memory workspace is unavailable for this invocation and project");
    return workspace;
  }

  close(invocationId: string): void {
    this.entries.delete(invocationId);
  }
}

function cloneDirectory(directory: MemoryDirectorySnapshot): MemoryDirectorySnapshot {
  return structuredClone(directory);
}

function cloneFile(file: MemoryFile | undefined): MemoryFile | null {
  return file ? structuredClone(file) : null;
}

function fileMap(directory: MemoryDirectorySnapshot): Map<string, MemoryFile> {
  return new Map(directory.files.map((file) => [file.path, structuredClone(file)]));
}

function stagedFile(path: string, content: string, original?: MemoryFile): MemoryFile {
  const now = original?.updatedAt ?? new Date(0).toISOString();
  return {
    path,
    content,
    ...memoryMetadata(content),
    byteLength: memoryByteLength(content),
    revision: original?.revision ?? 0,
    createdAt: original?.createdAt ?? now,
    updatedAt: now
  };
}

function countOccurrences(content: string, search: string): number {
  let count = 0;
  let offset = 0;
  while ((offset = content.indexOf(search, offset)) >= 0) {
    count += 1;
    offset += search.length;
  }
  return count;
}

function conflictMessage(result: Extract<MemoryCommitResult, { status: "conflict" }>, instruction: string): string {
  const paths = [...new Set(result.files.map((file) => file.path))].join(", ");
  return `Memory changed after you read it (${paths}). None of your staged changes were committed. ${instruction}`;
}
