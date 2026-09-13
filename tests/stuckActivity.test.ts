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
    expect(updates.at(-1)).toEqual({ phase: "question", status: "thinking", label: "Hobbes 正在思考" });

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
    expect(updates.at(-1)).toEqual({ phase: "note", status: "still-working", label: "Hobbes 还在琢磨……" });
  });

  it("maps content-free Provider progress and lets heartbeats prevent false quiet activity", () => {
    const updates: unknown[] = [];
    const projector = new StuckActivityProjector("question", (activity) => updates.push(activity), {
      displayDelayMs: 0, debounceMs: 0, minimumVisibleMs: 0, quietAfterMs: 4_000
    });
    projector.accept({ type: "provider/progress", invocationId: "invocation", requestId: "request", phase: "waiting", elapsedMs: 0 });
    vi.advanceTimersByTime(0);
    expect(updates.at(-1)).toEqual({ phase: "question", status: "thinking", label: "Hobbes 正在思考" });

    for (let second = 1; second <= 5; second += 1) {
      vi.advanceTimersByTime(1_000);
      projector.accept({
        type: "provider/progress", invocationId: "invocation", requestId: "request", phase: "reasoning",
        elapsedMs: second * 1_000, chunks: second, frames: second
      });
      vi.advanceTimersByTime(0);
    }
    expect(updates).not.toContainEqual(expect.objectContaining({ label: "Hobbes 还在琢磨……" }));
    expect(updates.at(-1)).toEqual({ phase: "question", status: "thinking", label: "Hobbes 正在冥思苦想" });

    projector.accept({
      type: "provider/progress", invocationId: "invocation", requestId: "request", phase: "responding",
      elapsedMs: 5_100, chunks: 6, frames: 6
    });
    vi.advanceTimersByTime(0);
    expect(updates.at(-1)).toEqual({ phase: "question", status: "preparing-result", label: "Hobbes 正在整理思路" });
  });

  it("does not project Provider progress metadata or private content", () => {
    const projected = projectActivity("question", {
      type: "provider/progress",
      invocationId: "private-invocation",
      requestId: "private-request",
      phase: "reasoning",
      elapsedMs: 1_000,
      chunks: 2,
      frames: 1
    });
    expect(projected).toEqual({ phase: "question", status: "thinking", label: "Hobbes 正在冥思苦想" });
    expect(JSON.stringify(projected)).not.toContain("private");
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

  it("describes Memory tool calls as attempts rather than successful commits", () => {
    expect(projectActivity("question", {
      type: "tool/requested",
      invocationId: "invocation",
      callId: "list",
      toolName: "list_memory_files",
      activityKey: "project-memory.read"
    })).toEqual({ phase: "question", status: "reading-memory", label: "正在回忆往事……" });

    for (const toolName of ["write_memory_file", "edit_memory_file", "delete_memory_file"]) {
      expect(projectActivity("note", {
        type: "tool/requested",
        invocationId: "invocation",
        callId: toolName,
        toolName,
        activityKey: "project-memory.stage"
      })).toEqual({ phase: "note", status: "maintaining-memory", label: "你的文字让 Hobbes 印象深刻……" });
    }

    expect(projectActivity("note", {
      type: "tool/requested",
      invocationId: "invocation",
      callId: "commit",
      toolName: "commit_memory_changes",
      activityKey: "project-memory.stage"
    })).toEqual({ phase: "note", status: "maintaining-memory", label: "Hobbes 正在整理记忆……" });
  });

  it("shows specific tool activity immediately and does not let the next provider request erase it", () => {
    const updates: Array<{ label: string } | null> = [];
    const projector = new StuckActivityProjector("question", (activity) => updates.push(activity), {
      displayDelayMs: 0, debounceMs: 120, minimumVisibleMs: 600, quietAfterMs: 4_000
    });
    projector.accept({ type: "provider/requested", invocationId: "invocation", requestId: "first" });
    vi.runOnlyPendingTimers();
    expect(updates.at(-1)?.label).toBe("Hobbes 正在思考");

    projector.accept({
      type: "tool/requested",
      invocationId: "invocation",
      callId: "read",
      toolName: "read_story_info",
      activityKey: "story-info.read"
    });
    expect(updates.at(-1)?.label).toBe("Hobbes 正在梳理故事信息");

    projector.accept({ type: "provider/requested", invocationId: "invocation", requestId: "second" });
    vi.advanceTimersByTime(599);
    expect(updates.at(-1)?.label).toBe("Hobbes 正在梳理故事信息");
    vi.advanceTimersByTime(1);
    expect(updates.at(-1)?.label).toBe("Hobbes 正在思考");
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
