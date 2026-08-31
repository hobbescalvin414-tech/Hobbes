import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StuckActivityProjector, projectActivity } from "../src/app/stuckActivity";

describe("Stuck activity projection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
  });

  afterEach(() => vi.useRealTimers());

  it("does not flash for work that completes before the display delay", () => {
    const updates: unknown[] = [];
    const projector = new StuckActivityProjector("question", (activity) => updates.push(activity));
    projector.accept({ type: "provider/requested", invocationId: "invocation", requestId: "request" });
    vi.advanceTimersByTime(200);
    projector.finish();
    vi.runAllTimers();
    expect(updates).toEqual([]);
  });

  it("debounces changes, keeps the final state visible briefly, and then clears it", () => {
    const updates: unknown[] = [];
    const projector = new StuckActivityProjector("question", (activity) => updates.push(activity), {
      displayDelayMs: 400, debounceMs: 120, minimumVisibleMs: 600, quietAfterMs: 4_000
    });
    projector.accept({ type: "context/preparing", invocationId: "invocation", activityKey: "manuscript.focus" });
    vi.advanceTimersByTime(400);
    expect(updates).toEqual([{ phase: "question", status: "reading-selection", label: "Hobbes 正在阅读" }]);

    projector.accept({ type: "provider/requested", invocationId: "invocation", requestId: "request" });
    vi.advanceTimersByTime(599);
    expect(updates).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(updates.at(-1)).toEqual({ phase: "question", status: "thinking", label: "Hobbes 正在冥思苦想" });

    projector.finish();
    vi.advanceTimersByTime(599);
    expect(updates.at(-1)).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(updates.at(-1)).toBeNull();
  });

  it("shows a neutral state during a long quiet interval", () => {
    const updates: unknown[] = [];
    const projector = new StuckActivityProjector("note", (activity) => updates.push(activity));
    projector.accept({ type: "provider/requested", invocationId: "invocation", requestId: "request" });
    vi.advanceTimersByTime(4_120);
    expect(updates.at(-1)).toEqual({ phase: "note", status: "still-working", label: "Hobbes 正在打瞌睡" });
  });

  it("never projects call IDs, arguments, protocol categories, or provider details", () => {
    const projected = projectActivity("question", {
      type: "tool/requested",
      invocationId: "secret-invocation",
      callId: "secret-call",
      toolName: "private-internal-name",
      activityKey: "manuscript.search"
    });
    expect(projected).toEqual({ phase: "question", status: "searching-manuscript", label: "Hobbes 正在阅读" });
    expect(JSON.stringify(projected)).not.toContain("secret");
    expect(projectActivity("question", {
      type: "protocol/repairing",
      invocationId: "secret-invocation",
      category: "raw private validation detail"
    })).toBeNull();
  });

  it("clears visible activity immediately on failure", () => {
    const updates: unknown[] = [];
    const projector = new StuckActivityProjector("question", (activity) => updates.push(activity), {
      displayDelayMs: 0, debounceMs: 0, minimumVisibleMs: 600, quietAfterMs: 4_000
    });
    projector.accept({ type: "provider/requested", invocationId: "invocation", requestId: "request" });
    vi.runOnlyPendingTimers();
    expect(updates.at(-1)).not.toBeNull();

    projector.accept({ type: "invocation/completed", invocationId: "invocation", status: "failed" });

    expect(updates.at(-1)).toBeNull();
  });
});
