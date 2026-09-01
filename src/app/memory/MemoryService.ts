import { randomUUID } from "node:crypto";
import type { MemoryDirectorySnapshot, MemoryMode } from "../../domain/memoryFiles";
import type { MemoryFileStore } from "../../storage/MemoryFileStore";
import { MemoryWorkspaces, type MemoryView } from "./MemoryWorkspace";

export class MemoryService {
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
    this.workspaces.close(invocationId);
  }

  list(invocationId: string, projectId: string) {
    return this.workspaces.get(invocationId, projectId).list();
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

  write(invocationId: string, projectId: string, path: string, content: string) {
    return this.workspaces.get(invocationId, projectId).write(path, content);
  }

  edit(
    invocationId: string,
    projectId: string,
    path: string,
    edits: readonly { oldText: string; newText: string; replaceAll?: boolean }[]
  ) {
    return this.workspaces.get(invocationId, projectId).edit(path, edits);
  }

  delete(invocationId: string, projectId: string, path: string): void {
    this.workspaces.get(invocationId, projectId).delete(path);
  }

  commit(invocationId: string, projectId: string) {
    const workspace = this.workspaces.get(invocationId, projectId);
    const input = workspace.commitInput();
    if (!input) {
      const generation = workspace.generation();
      this.workspaces.close(invocationId);
      return { status: "no-changes" as const, generation, changedFiles: [] as string[] };
    }
    let result;
    try {
      result = this.store.commitMemoryChanges(input);
    } catch {
      return workspace.failCommit();
    }
    if (result.status === "committed") {
      // One successful durable commit ends Memory work for this invocation.
      // This also prevents a post-commit read from crossing the invocation's
      // immutable Memory snapshot boundary.
      this.workspaces.close(invocationId);
      return result;
    }
    let latest;
    try {
      latest = this.store.getMemoryDirectory(projectId);
    } catch {
      return workspace.failCommit();
    }
    const decision = workspace.rejectCommit(result, latest);
    return decision.status === "deferred"
      ? decision
      : {
          ...result,
          ...decision,
          conflictId: randomUUID(),
          files: result.files,
          requiredNextAction: "resolve-memory-conflict" as const
        };
  }
}
