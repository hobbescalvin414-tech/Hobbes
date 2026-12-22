import { randomUUID } from "node:crypto";
import type { MemoryClaim } from "../../domain/memoryClaims";
import type { MemoryDirectorySnapshot, MemoryMode } from "../../domain/memoryFiles";
import type { MemoryFileStore } from "../../storage/MemoryFileStore";
import { MemoryWorkspaces, type MemoryView, type MemoryWorkspace } from "./MemoryWorkspace";

export class MemoryService {
  private readonly completed = new Map<string, { status: "committed" | "no-changes" | "deferred" | "failed" }>();
  constructor(
    private readonly store: MemoryFileStore,
    private readonly workspaces = new MemoryWorkspaces()
  ) {}

  open(input: { invocationId: string; projectId: string; mode: MemoryMode; base?: MemoryDirectorySnapshot }): MemoryDirectorySnapshot {
    const base = structuredClone(input.base ?? this.store.getMemoryDirectory(input.projectId));
    this.workspaces.open({ ...input, base });
    return base;
  }

  close(invocationId: string): void {
    this.completed.delete(invocationId);
    this.workspaces.close(invocationId);
  }

  takeCompletion(invocationId: string) {
    const result = this.completed.get(invocationId);
    this.completed.delete(invocationId);
    return result;
  }

  list(invocationId: string, projectId: string) {
    return this.workspaces.get(invocationId, projectId).list();
  }

  forReview(invocationId: string, projectId: string, view: MemoryView) {
    return this.workspaces.get(invocationId, projectId).forReview(view);
  }

  read(invocationId: string, projectId: string, path: string, view?: MemoryView) {
    return this.workspaces.get(invocationId, projectId).read(path, view);
  }

  generation(invocationId: string, projectId: string, view?: MemoryView): number {
    return this.workspaces.get(invocationId, projectId).generation(view);
  }

  hasStaged(invocationId: string, projectId: string, path: string): boolean {
    return this.workspaces.get(invocationId, projectId).hasStaged(path);
  }

  hasAnyStaged(invocationId: string, projectId: string): boolean {
    return this.workspaces.get(invocationId, projectId).hasAnyStaged();
  }

  isEmpty(invocationId: string, projectId: string, view?: MemoryView): boolean {
    return this.workspaces.get(invocationId, projectId).isEmpty(view);
  }

  write(invocationId: string, projectId: string, path: string, content: string, claims?: MemoryClaim[]) {
    return this.workspaces.get(invocationId, projectId).write(path, content, claims);
  }

  edit(
    invocationId: string,
    projectId: string,
    path: string,
    edits: readonly { oldText: string; newText: string; replaceAll?: boolean }[],
    claims?: MemoryClaim[]
  ) {
    return this.workspaces.get(invocationId, projectId).edit(path, edits, claims);
  }

  delete(invocationId: string, projectId: string, path: string): void {
    this.workspaces.get(invocationId, projectId).delete(path);
  }

  decide(invocationId: string, projectId: string, ...args: Parameters<MemoryWorkspace["decide"]>) {
    return this.workspaces.get(invocationId, projectId).decide(...args);
  }

  commit(invocationId: string, projectId: string) {
    const workspace = this.workspaces.get(invocationId, projectId);
    const input = workspace.commitInput();
    if (!input) {
      const generation = workspace.generation();
      this.workspaces.close(invocationId);
      const result = { status: "no-changes" as const, generation, changedFiles: [] as string[] };
      this.completed.set(invocationId, result);
      return result;
    }
    let result;
    try {
      result = this.store.commitMemoryChanges(input);
    } catch {
      const failed = workspace.failCommit();
      this.completed.set(invocationId, failed);
      return failed;
    }
    if (result.status === "committed") {
      // One successful durable commit ends Memory work for this invocation.
      // This also prevents a post-commit read from crossing the invocation's
      // immutable Memory snapshot boundary.
      this.workspaces.close(invocationId);
      this.completed.set(invocationId, result);
      return result;
    }
    let latest;
    try {
      latest = this.store.getMemoryDirectory(projectId);
    } catch {
      const failed = workspace.failCommit();
      this.completed.set(invocationId, failed);
      return failed;
    }
    const decision = workspace.rejectCommit(result, latest);
    const resolved = decision.status === "deferred"
      ? decision
      : {
          ...result,
          ...decision,
          conflictId: randomUUID(),
          files: result.files,
          requiredNextAction: "resolve-memory-conflict" as const
        };
    if (resolved.status === "deferred") this.completed.set(invocationId, resolved);
    return resolved;
  }
}
