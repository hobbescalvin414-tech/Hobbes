import { DomainError } from "../../shared/domainError";
import { updateClaims, type ClaimDecision, type ClaimInput, type MemoryClaim, type MemorySource } from "../../domain/memoryClaims";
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
  | { operation: "write"; content: string; claims?: MemoryClaim[] }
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
    if (!fileMap(this.base).has(MEMORY_INDEX_PATH)) throw new Error("项目 Memory 缺少 MEMORY.md");
  }

  list(): MemoryDirectorySnapshot {
    this.directoryRead = true;
    return this.stagedDirectory();
  }

  // Checking dependencies must not count as the model reading the directory.
  forReview(view: MemoryView): MemoryDirectorySnapshot {
    if (view === "staged") return this.stagedDirectory();
    if (view === "base") return cloneDirectory(this.base);
    if (!this.latest) throw latestUnavailable();
    return cloneDirectory(this.latest);
  }

  generation(view: MemoryView = "staged"): number {
    if (view === "latest") {
      if (!this.latest) throw latestUnavailable();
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
      if (!this.latest) throw latestUnavailable();
      return isMemoryDirectoryEmpty(this.latest);
    }
    return isMemoryDirectoryEmpty(this.stagedDirectory());
  }

  read(path: string, view: MemoryView = "staged"): MemoryFile | null {
    validateMemoryPath(path);
    if (view === "latest") {
      if (!this.latest) throw latestUnavailable();
      if (!this.conflictedPaths.has(path)) throw new DomainError("memory-latest-path-unavailable", "latest 视图只能读取上一次冲突报告的文件；读取其他文件请使用 base 或 staged 视图。");
      this.latestReadPaths.add(path);
      if (path === MEMORY_INDEX_PATH) this.latestDirectoryRead = true;
      return cloneFile(fileMap(this.latest).get(path));
    }
    this.readPaths.add(path);
    if (view === "base") return cloneFile(fileMap(this.base).get(path));
    const staged = this.staged.get(path);
    if (staged?.operation === "delete") return null;
    if (staged?.operation === "write") return cloneFile(this.currentFile(path));
    return cloneFile(fileMap(this.base).get(path));
  }

  write(path: string, content: string, updates?: MemoryClaim[]): "create" | "replace" {
    this.assertWritable();
    validateMemoryPath(path);
    this.assertContentSize(path, content);
    const current = this.currentFile(path);
    this.assertReadBeforeWrite(path, !!current);
    const previous = this.staged.get(path);
    const source = !previous && this.latestReadPaths.has(path) && this.latest
      ? fileMap(this.latest).get(path) : current;
    this.staged.set(path, { operation: "write", content, claims: updateClaims(content, source?.claims, updates) });
    try {
      this.assertDirectoryLimits();
    } catch (error) {
      if (previous) this.staged.set(path, previous);
      else this.staged.delete(path);
      throw error;
    }
    return current ? "replace" : "create";
  }

  edit(path: string, edits: readonly { oldText: string; newText: string; replaceAll?: boolean }[], updates?: MemoryClaim[]): string {
    this.assertWritable();
    validateMemoryPath(path);
    const current = this.currentFile(path);
    if (!current) throw new DomainError("memory-file-missing", "Memory 文件不存在；请先列出文件确认路径，需要新增时使用 write_memory_file。");
    this.assertReadBeforeWrite(path, true);
    let content = current.content;
    for (const edit of edits) {
      if (!edit.oldText) throw new DomainError("memory-edit-empty", "Memory 编辑的 oldText 不能为空；请使用已读取的完整匹配文本。");
      const occurrences = countOccurrences(content, edit.oldText);
      if (occurrences === 0) throw new DomainError("memory-edit-not-found", "未找到 Memory 编辑文本；请读取 staged 视图，并使用其中的精确原文作为 oldText。");
      if (!edit.replaceAll && occurrences !== 1) throw new DomainError("memory-edit-ambiguous", "Memory 编辑文本不唯一；请使用更大的精确匹配范围，或仅在确实要替换全部匹配时使用 replaceAll。");
      content = edit.replaceAll ? content.split(edit.oldText).join(edit.newText) : content.replace(edit.oldText, edit.newText);
    }
    this.write(path, content, updates);
    return content;
  }

  decide(path: string, decision: ClaimDecision, resolve: (ref: ClaimInput["sources"][number]) => MemorySource): string {
    this.assertWritable();
    validateMemoryPath(path);
    this.assertReadBeforeWrite(path, true);
    const file = this.currentFile(path);
    const claim = file?.claims?.find(item => item.id === decision.id);
    if (!file || !claim) throw new DomainError("memory-claim-missing", "找不到这条判断，请重新读取暂存文件并核对编号。");
    const replacement = decision.action === "forget" ? "" : decision.action === "revise" ? decision.text : claim.text;
    if (decision.action === "revise" && replacement === claim.text) {
      throw new DomainError("memory-claim-unchanged", "判断原句没有变化，请用 confirm 更新依据。");
    }
    // Use literal replacement, including when the new prose contains dollar signs.
    const content = file.content.replace(claim.text, () => replacement);
    if (file.claims?.some(other => other.id !== claim.id && !content.includes(other.text))) {
      throw new DomainError("memory-claim-overlap", "改动会同时移除其他判断，请用完整编辑明确处理重叠原句。");
    }
    const updates: MemoryClaim[] = [];
    if (decision.action === "clear_history") {
      updates.push({ ...claim, history: [] });
    } else if (decision.action !== "forget") {
      const sources = decision.sources.map(resolve);
      const previous = decision.action === "revise" && decision.keepPrevious;
      const history = previous ? [
        ...(claim.history ?? []), { text: claim.text, reason: previous, savedAt: new Date().toISOString() }
      ].slice(-3) : claim.history;
      updates.push({ id: claim.id, text: replacement, sources, history });
    }
    this.write(path, content, updates);
    return content;
  }

  delete(path: string): void {
    this.assertWritable();
    validateMemoryPath(path);
    if (path === MEMORY_INDEX_PATH) throw new DomainError("memory-index-required", "不得删除 MEMORY.md；删除主题时请保留并更新索引。", false);
    const current = this.currentFile(path);
    if (!current) throw new DomainError("memory-file-missing", "Memory 文件不存在；请先列出文件确认路径，无需删除不存在的文件。");
    this.assertReadBeforeWrite(path, true);
    this.staged.set(path, { operation: "delete" });
  }

  commitInput(): CommitMemoryChangesInput | null {
    this.assertWritable();
    if (this.staged.size === 0) return null;
    const changes = this.changes();
    if (changes.length === 0) return null;
    if (changes.some((change) => change.operation !== "update") && !changes.some((change) => change.path === MEMORY_INDEX_PATH)) {
      throw new DomainError("memory-index-update-required", "创建或删除主题文件时，必须在同一次提交中更新 MEMORY.md；请先读取索引，暂存对应的链接变更后再提交。");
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
    if (this.writesDisabled) throw new DomainError("memory-writes-disabled", "本次调用已禁用 Memory 写入；请停止 Memory 工作并完成主要任务。", false);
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
        message: "Memory 再次发生变化。暂存的变更均未提交。停止本次调用中的 Memory 工作，并完成主要任务。"
      };
    }
    if (this.conflicts === 3) {
      return {
        status: "conflict",
        conflictCount: 3,
        retryAllowed: "important-only",
        message: conflictMessage(result, "只有当这些信息持久、重要且难以恢复时才再重试一次；否则停止 Memory 工作并完成主要任务。")
      };
    }
    return {
      status: "conflict",
      conflictCount: this.conflicts as 1 | 2,
      retryAllowed: true,
      message: conflictMessage(result, "读取 base、latest 和 staged 版本，按语义解决冲突后重试。")
    };
  }

  failCommit(): MemoryFailureDecision {
    this.writesDisabled = true;
    return {
      status: "failed",
      code: "memory-persistence-failed",
      retryAllowed: false,
      committed: false,
      message: "Memory 无法保存。保留主要任务结果，本次调用中不要重试 Memory。"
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
        if (!expected) throw new DomainError("memory-latest-read-required", `重新尝试删除前，请先读取 latest 视图中的 ${path}`);
        return [{ operation: "delete", path, expectedRevision: expected.revision }];
      }
      const metadata = { ...memoryMetadata(staged.content), ...(staged.claims ? { claims: staged.claims } : {}) };
      if (!expected) return [{ operation: "create", path, content: staged.content, ...metadata }];
      if (expected.content === staged.content && JSON.stringify(expected.claims) === JSON.stringify(staged.claims)) return [];
      return [{ operation: "update", path, expectedRevision: expected.revision, content: staged.content, ...metadata }];
    });
  }

  private stagedDirectory(): MemoryDirectorySnapshot {
    const files = fileMap(this.base);
    for (const [path, staged] of this.staged) {
      if (staged.operation === "delete") files.delete(path);
      else files.set(path, stagedFile(path, staged, files.get(path)));
    }
    return { generation: this.base.generation, files: [...files.values()].sort((left, right) => left.path.localeCompare(right.path)) };
  }

  private currentFile(path: string): MemoryFile | undefined {
    const staged = this.staged.get(path);
    if (staged?.operation === "delete") return undefined;
    if (staged?.operation === "write") return stagedFile(path, staged, fileMap(this.base).get(path));
    return fileMap(this.base).get(path);
  }

  private assertReadBeforeWrite(path: string, exists: boolean): void {
    if (exists && !this.readPaths.has(path) && !this.latestReadPaths.has(path)) {
      throw new DomainError("memory-read-required", `修改前请先读取 ${path}；使用 read_memory_file 的 base 或 staged 视图，读取后再修改。`);
    }
    if (!exists && !this.directoryRead && !this.latestDirectoryRead && !this.readPaths.has(path) && !this.latestReadPaths.has(path)) {
      throw new DomainError("memory-directory-read-required", "创建文件前，请先列出 Memory 文件或读取这个尚不存在的路径；新增主题还需读取并更新 MEMORY.md。");
    }
  }

  private assertContentSize(path: string, content: string): void {
    const limit = path === MEMORY_INDEX_PATH ? MEMORY_LIMITS.indexBytes : MEMORY_LIMITS.topicBytes;
    if (memoryByteLength(content) > limit) throw new DomainError("memory-file-too-large", `${path} 超过 Memory 文件大小限制（${limit} 字节）；请精简内容或拆分主题后重试。`);
  }

  private assertDirectoryLimits(): void {
    validateMemoryDirectory(this.stagedDirectory().files);
  }

  private assertWritable(): void {
    if (this.writesDisabled) throw new DomainError("memory-writes-disabled", "本次调用已禁用 Memory 写入；请停止 Memory 工作并完成主要任务。", false);
  }
}

function latestUnavailable(): DomainError {
  return new DomainError("memory-latest-unavailable", "latest 视图仅在提交冲突后可用；请改用 base 或 staged 读取本次任务的快照。只读任务无需也不能制造提交冲突。");
}

export class MemoryWorkspaces {
  private readonly entries = new Map<string, MemoryWorkspace>();

  open(input: ConstructorParameters<typeof MemoryWorkspace>[0]): MemoryWorkspace {
    if (this.entries.has(input.invocationId)) throw new Error("本次调用的 Memory workspace 已存在");
    const workspace = new MemoryWorkspace(input);
    this.entries.set(input.invocationId, workspace);
    return workspace;
  }

  get(invocationId: string, projectId: string): MemoryWorkspace {
    const workspace = this.entries.get(invocationId);
    if (!workspace || workspace.projectId !== projectId) throw new DomainError("memory-workspace-unavailable", "本次调用和项目没有可用的 Memory workspace；Memory 可能已结束或不可用，请停止 Memory 工作并完成主要任务。", false);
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

function stagedFile(path: string, { content, claims }: Extract<StagedFile, { operation: "write" }>, original?: MemoryFile): MemoryFile {
  const now = original?.updatedAt ?? new Date(0).toISOString();
  return {
    path,
    content,
    ...memoryMetadata(content),
    ...(claims ? { claims: structuredClone(claims) } : {}),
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
  return `读取后 Memory 已发生变化（${paths}）。暂存的变更均未提交。${instruction}`;
}
