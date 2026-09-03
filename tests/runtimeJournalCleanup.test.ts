import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanExpiredRuntimeJournals, scheduleRuntimeJournalCleanup } from "../src/main/runtimeJournalCleanup";

afterEach(() => {
  vi.useRealTimers();
});

describe("runtime journal cleanup", () => {
  it("deletes expired journals at the supplied time", async () => {
    const deleteExpiredJournals = vi.fn(async () => 2);
    const now = new Date("2026-09-02T10:00:00.000Z");

    await cleanExpiredRuntimeJournals({ deleteExpiredJournals }, () => now);

    expect(deleteExpiredJournals).toHaveBeenCalledWith(now);
  });

  it("reports cleanup failures without rejecting application startup", async () => {
    const failure = new Error("database busy");
    const onError = vi.fn();

    await expect(cleanExpiredRuntimeJournals({
      deleteExpiredJournals: vi.fn(async () => { throw failure; })
    }, undefined, onError)).resolves.toBeUndefined();

    expect(onError).toHaveBeenCalledWith(failure);
  });

  it("runs low-frequency cleanup until stopped", async () => {
    vi.useFakeTimers();
    const deleteExpiredJournals = vi.fn(async () => 0);
    const stop = scheduleRuntimeJournalCleanup(
      { deleteExpiredJournals },
      { intervalMs: 1_000, now: () => new Date("2026-09-02T11:00:00.000Z") }
    );

    await vi.advanceTimersByTimeAsync(2_000);
    expect(deleteExpiredJournals).toHaveBeenCalledTimes(2);

    stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(deleteExpiredJournals).toHaveBeenCalledTimes(2);
  });
});
