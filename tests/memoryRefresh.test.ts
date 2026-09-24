import { describe, expect, it, vi } from "vitest";
import type { CruiseStatusView } from "../src/domain/cruise";
import type { MemoryDirectorySnapshot } from "../src/domain/memoryFiles";
import { MemoryRefresh } from "../src/renderer/src/memory/MemoryRefresh";

function snapshot(revision: number): MemoryDirectorySnapshot {
  return {
    generation: 1,
    files: [{ path: "MEMORY.md", content: `revision ${revision}`, revision, byteLength: 10, createdAt: "", updatedAt: "" }]
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function cruise(projectId: string, completedAt?: string): CruiseStatusView {
  return { projectId, lastCompletedAt: completedAt, lastStatus: "succeeded", sessionRunCount: 1, mode: "quiet", activity: "sleeping", label: "" };
}

describe("opened project Memory refresh", () => {
  it("keeps the latest response even when content revisions share one directory generation", async () => {
    const first = deferred<MemoryDirectorySnapshot>();
    const second = deferred<MemoryDirectorySnapshot>();
    const apply = vi.fn();
    const refresh = new MemoryRefresh("a", vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise), vi.fn(), apply);
    const oldRead = refresh.refresh();
    const newRead = refresh.refresh();
    second.resolve(snapshot(3));
    await newRead;
    first.resolve(snapshot(2));
    await oldRead;
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0]).toEqual(snapshot(3));
  });

  it("ignores responses and callbacks from a disposed project, including reopening the same ID", async () => {
    const pending = deferred<MemoryDirectorySnapshot>();
    const apply = vi.fn();
    const load = vi.fn(() => pending.promise);
    const old = new MemoryRefresh("a", load, vi.fn(), apply);
    const read = old.refresh();
    old.dispose();
    const reopened = new MemoryRefresh("a", async () => snapshot(3), vi.fn(), apply);
    await reopened.refresh();
    pending.resolve(snapshot(2));
    await read;
    await old.refresh();
    expect(load).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0]).toEqual(snapshot(3));
  });

  it("keeps accepted queued updates during later reads but invalidates them on project exit", async () => {
    const apply = vi.fn();
    const refresh = new MemoryRefresh("a", async () => snapshot(2), vi.fn(), apply);
    await refresh.refresh();
    const isCurrent = apply.mock.calls[0][1] as () => boolean;
    expect(isCurrent()).toBe(true);
    await refresh.refresh();
    expect(isCurrent()).toBe(true);
    const latestIsCurrent = apply.mock.calls[1][1] as () => boolean;
    refresh.dispose();
    expect(isCurrent()).toBe(false);
    expect(latestIsCurrent()).toBe(false);
  });

  it("refreshes each cruise completion once and ignores other projects or progress events", async () => {
    const load = vi.fn(async () => snapshot(2));
    const refresh = new MemoryRefresh("a", load, vi.fn(), vi.fn());
    await refresh.cruiseCompleted(cruise("b", "first"));
    await refresh.cruiseCompleted(cruise("a"));
    expect(load).not.toHaveBeenCalled();
    await refresh.cruiseCompleted(cruise("a", "first"));
    await refresh.cruiseCompleted({ ...cruise("a", "first"), lastStatus: "waiting" });
    await refresh.cruiseCompleted(cruise("a", "second"));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("prevents a read started before clear from restoring the deleted Memory", async () => {
    const pending = deferred<MemoryDirectorySnapshot>();
    const apply = vi.fn();
    const cleared = snapshot(4);
    const refresh = new MemoryRefresh("a", () => pending.promise, async () => cleared, apply);
    const oldRead = refresh.refresh();
    await refresh.clear(snapshot(2));
    pending.resolve(snapshot(3));
    await oldRead;
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0]).toEqual(cleared);
  });

  it("waits for clear before reads requested by a panel opening or Stuck completion", async () => {
    const clearing = deferred<MemoryDirectorySnapshot>();
    const load = vi.fn(async () => snapshot(5));
    const apply = vi.fn();
    const refresh = new MemoryRefresh("a", load, () => clearing.promise, apply);
    const clear = refresh.clear(snapshot(2));
    const read = refresh.refresh();
    expect(load).not.toHaveBeenCalled();
    clearing.resolve(snapshot(4));
    await Promise.all([clear, read]);
    expect(apply.mock.calls.map(([memory]) => memory)).toEqual([snapshot(4), snapshot(5)]);
  });

  it("reloads on clear conflict without retrying the deletion", async () => {
    const conflict = new Error("Memory changed");
    const clearSnapshot = vi.fn(async () => { throw conflict; });
    const apply = vi.fn();
    const refresh = new MemoryRefresh("a", async () => snapshot(3), clearSnapshot, apply);
    await expect(refresh.clear(snapshot(2))).rejects.toBe(conflict);
    expect(clearSnapshot).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0]).toEqual(snapshot(3));
  });

  it("ignores a clear result after leaving the project", async () => {
    const clearing = deferred<MemoryDirectorySnapshot>();
    const apply = vi.fn();
    const refresh = new MemoryRefresh("a", vi.fn(), () => clearing.promise, apply);
    const clear = refresh.clear(snapshot(2));
    refresh.dispose();
    clearing.resolve(snapshot(3));
    await clear;
    expect(apply).not.toHaveBeenCalled();
  });

  it("retains displayed Memory on a read failure and allows the next refresh", async () => {
    const apply = vi.fn();
    const load = vi.fn().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce(snapshot(3));
    const refresh = new MemoryRefresh("a", load, vi.fn(), apply);
    await expect(refresh.refresh()).rejects.toThrow("unavailable");
    expect(apply).not.toHaveBeenCalled();
    await refresh.refresh();
    expect(apply.mock.calls[0][0]).toEqual(snapshot(3));
  });
});
