import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewActivityMessage, ReviewResult } from "../src/shared/review";

// The project uses node-only Vitest. This small lifecycle harness runs the actual
// hook's async state transitions without adding a browser or a test renderer.
// Browser focus/layout and React scheduling are still covered by manual acceptance.
const hooks = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  effects: new Map<number, { deps?: readonly unknown[]; cleanup?: () => void }>(),
  scheduled: [] as (() => void)[],
  dirty: false
}));

vi.mock("react", () => ({
  useState<T>(initial: T): [T, (value: T | ((previous: T) => T)) => void] {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = initial;
    return [hooks.slots[index] as T, (value) => {
      const previous = hooks.slots[index] as T;
      const next = typeof value === "function" ? (value as (previous: T) => T)(previous) : value;
      if (!Object.is(previous, next)) hooks.dirty = true;
      hooks.slots[index] = next;
    }];
  },
  useRef<T>(initial: T): { current: T } {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
    return hooks.slots[index] as { current: T };
  },
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
    const index = hooks.cursor++;
    const previous = hooks.effects.get(index);
    if (deps && previous?.deps && deps.length === previous.deps.length && deps.every((value, offset) => Object.is(value, previous.deps![offset]))) return;
    hooks.scheduled.push(() => {
      previous?.cleanup?.();
      const cleanup = effect();
      hooks.effects.set(index, { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined });
    });
  }
}));

import { useReviewSession } from "../src/renderer/src/review/useReviewSession";

type Options = Parameters<typeof useReviewSession>[0];

function render(options: Options) {
  let session: ReturnType<typeof useReviewSession>;
  let iterations = 0;
  do {
    if (++iterations > 10) throw new Error("Hook did not settle");
    hooks.cursor = 0;
    hooks.dirty = false;
    session = useReviewSession(options);
    for (const effect of hooks.scheduled.splice(0)) effect();
  } while (hooks.dirty);
  return session;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function result(sessionId = "result", content = "车铃承担了过去回返的作用。"): ReviewResult {
  return {
    sessionId, content, title: "车铃与过去", saved: true, createdAt: "2026-09-13T00:00:10.000Z",
    source: {
      capturedAt: "2026-09-13T00:00:00.000Z", scope: "full", structureRevision: 1,
      storyInfoRevision: 1, memoryGeneration: 1,
      documents: [{ id: "chapter", title: "第一章", revision: 1 }],
      contextDocuments: [{ id: "chapter", revision: 1 }]
    }
  };
}

function options(overrides: Partial<Options> = {}): Options {
  return {
    projectId: "project", manuscriptMode: "chapters", documents: [{ id: "chapter", title: "第一章", revision: 1 }],
    currentDocumentId: "chapter", structureRevision: 1, storyInfoRevision: 1,
    onStart: vi.fn(async (input) => result(input.sessionId)),
    onCancel: vi.fn(async () => undefined),
    onList: vi.fn(async () => []), onSave: vi.fn(async (_projectId, sessionId) => result(sessionId)), onRemove: vi.fn(async () => true),
    ...overrides
  };
}

beforeEach(() => {
  hooks.cursor = 0;
  hooks.slots = [];
  hooks.effects.clear();
  hooks.scheduled = [];
  hooks.dirty = false;
});

afterEach(() => {
  for (const effect of hooks.effects.values()) effect.cleanup?.();
});

describe("review renderer lifecycle", () => {
  it("aborts a start while flush is pending and never launches the late Provider request", async () => {
    const flush = deferred<void>();
    const launch = vi.fn(async () => result());
    let signal!: AbortSignal;
    const input = options({ onStart: async (_input, _requestId, currentSignal) => {
      signal = currentSignal;
      await flush.promise;
      if (signal.aborted) throw new Error("Review cancelled");
      return launch();
    } });
    const pending = render(input).start();
    expect(render(input).busy).toBe(true);
    render(input).cancel();
    expect(signal.aborted).toBe(true);
    expect(input.onCancel).toHaveBeenCalledOnce();
    flush.resolve();
    await pending;
    expect(launch).not.toHaveBeenCalled();
    expect(render(input)).toMatchObject({ busy: false, result: null, activity: null, error: null });
  });

  it("switching project cancels the old request and ignores its late result and activity", async () => {
    const old = deferred<ReviewResult>();
    const callbacks = new Set<(message: ReviewActivityMessage) => void>();
    let oldRequestId = "";
    let signal!: AbortSignal;
    const input = options({
      onStart: async (_input, requestId, currentSignal) => { oldRequestId = requestId; signal = currentSignal; return old.promise; },
      subscribeActivity: (listener) => { callbacks.add(listener); return () => { callbacks.delete(listener); }; }
    });
    const pending = render(input).start();
    const next = { ...input, projectId: "another-project" };
    expect(render(next)).toMatchObject({ busy: false, result: null });
    expect(signal.aborted).toBe(true);
    for (const callback of callbacks) callback({ requestId: oldRequestId, label: "旧项目的活动" });
    old.resolve(result("old", "不能显示到新项目"));
    await pending;
    expect(render(next)).toMatchObject({ result: null, error: null, activity: null });
  });

  it("same-project rerenders preserve work and its result when the sidebar is hidden", async () => {
    const response = deferred<ReviewResult>();
    const input = options({ onStart: async () => response.promise });
    render(input).setFocus("人物的迟疑");
    const pending = render(input).start();
    // App owns the hook outside the conditional sidebar. Closing it rerenders
    // the same project; it does not unmount the hook or change its identity.
    expect(render({ ...input })).toMatchObject({ busy: true, focus: "人物的迟疑" });
    expect(input.onCancel).not.toHaveBeenCalled();
    response.resolve(result());
    await pending;
    expect(render({ ...input })).toMatchObject({ busy: false, result: result(), focus: "人物的迟疑" });
  });

  it("a failed or cancelled revision preserves the previous report and author feedback", async () => {
    const original = result();
    const restart = deferred<ReviewResult>();
    const input = options({ onStart: vi.fn().mockResolvedValueOnce(original).mockImplementationOnce(() => restart.promise) });
    await render(input).start();
    render(input).setFeedback("请重新考虑人物的意图");
    const pending = render(input).start();
    expect(render(input).result).toEqual(original);
    restart.reject(new Error("network unavailable"));
    await pending;
    expect(render(input)).toMatchObject({ result: original, busy: false });
    expect(render(input).error).toBeTruthy();

    const late = deferred<ReviewResult>();
    const next = { ...input, onStart: async () => late.promise };
    const cancelled = render(next).start();
    render(next).cancel();
    late.resolve(result("late", "不能覆盖之前的评论"));
    await cancelled;
    expect(render(next)).toMatchObject({ result: original, busy: false, error: null, feedback: "请重新考虑人物的意图" });
  });

  it("an older cancelled request cannot overwrite a newer review", async () => {
    const old = deferred<ReviewResult>();
    const current = deferred<ReviewResult>();
    const input = options({ onStart: vi.fn().mockImplementationOnce(() => old.promise).mockImplementationOnce(() => current.promise) });
    const first = render(input).start();
    render(input).cancel();
    const second = render(input).start();
    old.resolve(result("old", "旧评论"));
    await first;
    expect(render(input)).toMatchObject({ busy: true, result: null });
    current.resolve(result("current", "当前评论"));
    await second;
    expect(render(input)).toMatchObject({ busy: false, result: result("current", "当前评论") });
  });

  it("reports source changes in contextual chapters and keeps the result readable", async () => {
    const response = result();
    response.source.contextDocuments!.push({ id: "other-chapter", revision: 2 });
    const input = options({
      onStart: async () => response,
      documents: [{ id: "chapter", title: "第一章", revision: 1 }, { id: "other-chapter", title: "第二章", revision: 2 }]
    });
    await render(input).start();
    expect(render(input).sourceChanged).toBe(false);
    expect(render({ ...input, documents: [input.documents[0], { ...input.documents[1], revision: 3 }] }))
      .toMatchObject({ sourceChanged: true, result: response });
  });

  it("ending the interaction collapses the current result but keeps it in titled history", async () => {
    const input = options();
    await render(input).start();
    const current = render(input).result!;
    expect(render(input).reports).toEqual([expect.objectContaining({ id: current.sessionId, title: current.title })]);
    render(input).discard();
    expect(render(input).result).toBeNull();
    expect(render(input).reports).toEqual([expect.objectContaining({ id: current.sessionId, title: current.title, content: current.content })]);
    expect(input.onRemove).not.toHaveBeenCalled();
  });

  it("keeps an unsaved report visible on end and retries persistence without a new generation", async () => {
    const candidate = { ...result(), saved: false };
    const input = options({ onStart: vi.fn(async () => candidate) });
    await render(input).start();
    render(input).discard();
    expect(render(input)).toMatchObject({ result: candidate, reports: [], canStart: false });
    await render(input).saveResult();
    expect(render(input)).toMatchObject({ result: { ...candidate, saved: true }, canStart: false });
    expect(input.onStart).toHaveBeenCalledOnce();
    expect(input.onSave).toHaveBeenCalledWith("project", candidate.sessionId);
    render(input).discard();
    expect(render(input).reports).toHaveLength(1);
  });

  it("merges a late initial history load without losing the newly generated report", async () => {
    const history = deferred<Awaited<ReturnType<Options["onList"]>>>();
    const input = options({ onList: async () => history.promise });
    await render(input).start();
    const current = render(input).result!;
    history.resolve([{ id: "old", projectId: "project", title: "旧报告", content: "旧评论", createdAt: "2026-09-12T00:00:00Z", source: result().source }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(render(input).reports.map((report) => report.id)).toEqual([current.sessionId, "old"]);
  });

  it("does not call legacy reports stale when source revisions were not recorded", async () => {
    const input = options();
    expect(render(input).sourceHasChanges({ capturedAt: "2026-09-01T00:00:00Z", scope: "full" })).toBe(false);
  });

  it("revises the displayed report with new feedback and keeps both results in history", async () => {
    const input = options();
    await render(input).start();
    const original = render(input).result!;
    await render(input).start();
    expect(input.onStart).toHaveBeenCalledOnce();
    render(input).setFeedback("  他的沉默是主动选择，请修正判断。  ");
    const navigated = { ...input, currentDocumentId: "another-chapter" };
    await render(navigated).start();
    expect(input.onStart).toHaveBeenLastCalledWith(expect.objectContaining({
      revision: { reportId: original.sessionId, feedback: "他的沉默是主动选择，请修正判断。" },
      scope: original.source.scope, documentIds: ["chapter"]
    }), expect.any(String), expect.any(AbortSignal));
    const revised = render(navigated);
    expect(revised.result!.sessionId).not.toBe(original.sessionId);
    expect(revised.reports).toHaveLength(2);
    expect(revised.feedback).toBe("");
    revised.discard();
    render(navigated).selectReport(revised.reports.find((report) => report.id === original.sessionId)!);
    expect(render(navigated).result).toEqual(original);
    expect(input.onStart).toHaveBeenCalledTimes(2);
  });
});
