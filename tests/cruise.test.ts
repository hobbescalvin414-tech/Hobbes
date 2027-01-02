import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryMaintenanceCruiseTask, CruiseController, sourceFingerprint, type CruiseTask } from "../src/app/cruise";
import { cruiseBaseline, cruiseDiff } from "../src/app/cruiseDiff";
import type { DocumentContent } from "../src/domain/document";
import { MemoryStore } from "../src/storage/MemoryStore";
import { SqliteStore } from "../src/storage/SqliteStore";
import { memoryMaintenanceTask } from "../src/runtime/cruiseTasks";
import {
  AgentRuntime, FakeProvider, MemoryExecutionJournal, createMemoryTools,
  createProjectContextContributors, createProjectReadTools, createStoreProjectReader,
  toolCallEvents, type ProviderEvent, type ToolDefinition
} from "../src/runtime";
import { MemoryService } from "../src/app/memory/MemoryService";

class TestClock {
  value = 1_000;
  private nextId = 0;
  readonly timers = new Map<number, { at: number; callback: () => void }>();
  now = (): number => this.value;
  setTimeout = (callback: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = ++this.nextId;
    this.timers.set(id, { at: this.value + ms, callback });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  clearTimeout = (handle: ReturnType<typeof setTimeout>): void => { this.timers.delete(handle as unknown as number); };
  advance(ms: number): void {
    this.value += ms;
    for (const [id, timer] of [...this.timers]) {
      if (timer.at <= this.value) { this.timers.delete(id); timer.callback(); }
    }
  }
}

describe("author observation admission", () => {
  const timing = { pauseMs: 5, cooldownMs: 20, longWorkMs: 1000, maxRunsPerSession: 3, maxProfileRunsPerSession: 4 };
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  type Observer = NonNullable<ConstructorParameters<typeof CruiseController>[6]>;
  async function setup(observe?: Observer, run?: CruiseTask["run"], limits = timing) {
    const store = new MemoryStore();
    const project = store.openProject();
    const id = project.project.id;
    const doc = project.documents[0];
    const clock = new TestClock();
    const tasks: CruiseTask[] = run ? [{ id: "book", version: 1, activity: "reading", trackChanges: true, shouldRun: () => true, run }] : [];
    const controller = new CruiseController(store, tasks, limits, clock, undefined, undefined, observe);
    await controller.activate(id);
    await controller.updateSettings(id, "quiet", true);
    const save = (text: string) => {
      store.saveDocument(doc.id, manuscript(text), store.getDocument(doc.id)!.revision);
      controller.noteSuccessfulSave(id, doc.id);
    };
    const advance = async (ms: number) => { clock.advance(ms); await settle(); };
    return { store, id, doc, clock, controller, save, advance };
  }

  it("replays the same saves with identical work deadlines, consumption and baselines", async () => {
    async function replay(enabled: boolean) {
      const calls: string[] = [];
      const work = async () => { calls.push("work"); return "succeeded" as const; };
      const profile = async () => { calls.push("profile"); return true; };
      const { store, id, clock, advance, save } = await setup(enabled ? profile : undefined, work);
      const records = [];
      for (const [delay, input] of [[0,"雨"], [2,"雨夜"], [5,""], [10,"雨夜的钟"], [9,""], [1,""], [20,""], [30,"后来"], [5,""]] as const) {
        await advance(delay);
        if (input) save(input);
        const state = store.getCruiseState(id);
        const task = store.getCruiseTaskState(id, "book");
        records.push([clock.now(), state.sessionRunCount, state.nextEligibleAt, task?.lastStartedAt,
          task?.baseline?.chapters.map(c => [c.revision, c.paragraphs])]);
      }
      expect(calls).toEqual(enabled ? ["work","profile","work","profile","work","profile"] : ["work","work","work"]);
      return records;
    }
    expect(await replay(true)).toEqual(await replay(false));
  });

  it("waits for profile cleanup before starting the next due book task", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const h = await setup(async (_, signal) => {
      calls.push("profile");
      signal.addEventListener("abort", () => calls.push("abort"));
      await cleanup;
      calls.push("clean");
      return false;
    }, async () => { calls.push("work"); return "no-change"; });
    h.save("雪");
    await h.advance(5);
    await h.advance(20);
    expect(calls).toEqual(["work","profile","abort"]);
    release();
    await settle();
    await h.advance(20);
    expect(calls).toEqual(["work","profile","abort","clean","work","work"]);
  });

  it("waits for fresh idle time after a save during a work invocation", async () => {
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const profile = vi.fn(async () => true);
    const h = await setup(profile, async () => { await cleanup; return "succeeded"; });
    h.save("前");
    await h.advance(5);
    h.save("后");
    release();
    await settle();
    expect(profile).not.toHaveBeenCalled();
    await h.advance(20);
    expect(profile).toHaveBeenCalledTimes(1);
  });

  it("debounces new material and defers it until the last observation releases its slot", async () => {
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const profile = vi.fn(async () => { await cleanup; return true; });
    const h = await setup(profile);
    h.save("月光");
    await h.advance(5);
    h.controller.noteProfileInput(h.id);
    await h.advance(4);
    h.controller.noteProfileInput(h.id);
    await h.advance(5);
    expect(profile).toHaveBeenCalledTimes(1);
    release();
    await settle();
    expect(profile).toHaveBeenCalledTimes(2);
    await h.advance(60000);
    expect(profile).toHaveBeenCalledTimes(2);
  });

  it("preserves the book alarm after a profile failure and stops only the profile at its quota", async () => {
    const profile = vi.fn(async () => { throw new Error("unavailable"); });
    const work = vi.fn(async () => "no-change" as const);
    const h = await setup(profile, work, { ...timing, maxProfileRunsPerSession: 1 });
    h.save("雨");
    await h.advance(5);
    const due = h.store.getCruiseState(h.id).nextEligibleAt;
    h.controller.noteProfileInput(h.id);
    await h.advance(19);
    expect(work).toHaveBeenCalledTimes(1);
    expect(h.store.getCruiseState(h.id).nextEligibleAt).toBe(due);
    await h.advance(1);
    expect(work).toHaveBeenCalledTimes(2);
    h.save("雨停");
    await h.advance(60000);
    expect(work).toHaveBeenCalledTimes(3);
    expect(profile).toHaveBeenCalledTimes(1);
  });

  it.each(["lock", "off", "interactive", "switch", "failure", "close"])("preempts and isolates observation on %s", async reason => {
    const calls: string[] = [];
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const h = await setup(async (data, signal) => {
      calls.push(data.project.id);
      signal.addEventListener("abort", () => calls.push("abort"));
      await cleanup;
      calls.push("clean");
      signal.throwIfAborted();
      return true;
    });
    const { id, controller } = h;
    h.save("雨");
    await h.advance(5);
    const another = h.store.createProject({ template: "single", projectTitle: "另一本" });
    const pending = reason === "lock" ? controller.setSystemBlock("locked", true)
      : reason === "off" ? controller.updateSettings(id, "off")
      : reason === "interactive" ? controller.beginInteractive(id)
      : reason === "switch" ? controller.activate(another.project.id)
      : reason === "failure" ? controller.noteSaveFailure(id, "other") : controller.deactivate(id);
    await settle();
    expect(calls).toEqual([id, "abort"]);
    release();
    await pending;
    h.save("风");
    await h.advance(100);
    expect(calls).toEqual([id, "abort", "clean"]);
    expect(h.store.getCruiseState(id).sessionRunCount).toBe(0);
  });

  it("backs off independently, checks recovery, and never drains the queue in an idle loop", async () => {
    const profile = vi.fn(async () => true).mockRejectedValueOnce(new Error("unavailable"));
    const h = await setup(profile, undefined, { ...timing, maxProfileRunsPerSession: 2 });
    h.controller.noteProfileInput(h.id);
    await h.advance(5);
    expect(profile).not.toHaveBeenCalled();
    h.save("晨");
    h.store.saveDocumentRecovery(h.doc.id, h.doc.revision, h.doc.content);
    await h.advance(5);
    expect(profile).not.toHaveBeenCalled();
    h.store.deleteDocumentRecovery(h.doc.id);
    h.save("午");
    await h.advance(5);
    h.save("晚");
    await h.advance(5);
    await h.advance(60000);
    expect(profile).toHaveBeenCalledTimes(1);
    h.controller.noteProfileInput(h.id);
    await h.advance(5);
    expect(profile).toHaveBeenCalledTimes(2);
    h.save("夜");
    await h.advance(5);
    await h.advance(60000);
    expect(profile).toHaveBeenCalledTimes(2);
    expect(h.store.getCruiseState(h.id).sessionRunCount).toBe(0);
    expect(h.clock.timers.size).toBe(0);
  });
});

function manuscript(...lines: string[]): DocumentContent {
  return { schemaVersion: 1, value: { type: "doc", content: lines.map(text => ({
    type: "paragraph", content: [{ type: "text", text }]
  })) } };
}

describe("cruise changes", () => {
  it("reports net changes at the current paragraph positions and hides discarded chapters", () => {
    const store = new MemoryStore();
    const project = store.createProject({ template: "chapters", projectTitle: "湖" });
    const doc = project.documents[0];
    const phrase = "很长的开头".repeat(150);
    doc.content = manuscript("一样", phrase + "旧结尾", "原样", "删除句", "仍然一样");
    const old = cruiseBaseline(project);
    old.chapters.push({ id: "trash", title: "废弃章名", revision: 1, paragraphs: ["废弃正文"] });
    old.annotations.push({ id: "trash-note", documentId: "trash", text: "废弃批注", kind: "author-note", quote: "" });
    doc.revision++;
    doc.title = "阴天";
    doc.content = manuscript("一样", phrase + "新结尾", "原样", "仍然一样", "新增句");
    project.storyInfo.description = "新增设定";
    const current = cruiseBaseline(project, old);
    current.annotations.push({ id: "a", documentId: doc.id, text: "新增意图", kind: "author-intent", quote: "" });
    const diff = cruiseDiff(old, current);
    expect(diff).toContain("原第2章已移出正文");
    expect(diff).not.toMatch(/废弃|仍然一样/);
    expect(diff).toMatch(/改写 原第2段.*旧结尾.*新结尾/);
    expect(diff).toContain("删除 原第4段");
    expect(diff).toContain("新增 现第5段");
    expect(diff).toContain("新增意图");
    expect(diff).toContain("新增设定");
    expect(diff).toContain("阴天");
    expect(cruiseDiff(current, current)).toContain("无实质变化");
    store.close();
  });

  it("bounds large changes and distinguishes a first run from rewriting a chapter", () => {
    const store = new MemoryStore();
    const current = cruiseBaseline(store.openProject());
    const previous = structuredClone(current);
    expect(cruiseDiff(undefined, current)).toContain("首次巡航");
    previous.chapters[0].paragraphs = ["开头"];
    current.chapters[0].revision++;
    current.chapters[0].paragraphs = Array.from({ length: 700 }, (_, i) => "新增" + i);
    expect(cruiseDiff(previous, current)).toContain("大幅改动");
    current.chapters[0].paragraphs.unshift("开头");
    expect(cruiseDiff(previous, current)).toContain("新增 现第2～701段");
    current.annotations = Array.from({ length: 500 }, (_, i) => ({
      id: String(i), documentId: current.chapters[0].id, text: "长".repeat(500), kind: "author-note", quote: ""
    }));
    const diff = cruiseDiff(previous, current);
    expect(diff.length).toBeLessThan(5800);
    expect(diff).toContain("未全部列出");
    store.close();
  });

  it.each(["memory", "sqlite"])("keeps the last successful snapshot across interruption and retries (%s)", async kind => {
    const store = kind === "memory" ? new MemoryStore() : new SqliteStore(":memory:");
    try {
      const project = store.createProject({ template: "single", projectTitle: "湖" });
      const id = project.project.id, doc = project.documents[0];
      const clock = new TestClock();
      const reports: string[] = [];
      const task: CruiseTask = {
        id: "test", version: 1, activity: "reading", trackChanges: true, shouldRun: () => true,
        async run(_, signal, _activity, changes) {
          reports.push(changes!);
          if (reports.length === 2) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
          if (reports.length === 3) return "failed";
          if (reports.length === 4) return "deferred";
          return reports.length === 1 ? "no-change" : "succeeded";
        }
      };
      const controller = new CruiseController(store, [task], { pauseMs: 1, cooldownMs: 1, longWorkMs: 1000, maxRunsPerSession: 8 }, clock);
      await controller.activate(id);
      await controller.updateSettings(id, "quiet", true);
      function edit(text: string) {
        store.saveDocument(doc.id, manuscript(text), store.getProject(id).documents[0].revision);
        controller.noteSuccessfulSave(id, doc.id);
      }
      const state = () => store.getCruiseTaskState(id, task.id);
      edit("上次稿");
      clock.advance(2);
      edit("工作中修改");
      await vi.waitFor(() => expect(state()?.lastStatus).toBe("no-change"));
      expect(state()?.baseline?.chapters[0].paragraphs).toEqual(["上次稿"]);
      clock.advance(2);
      await controller.cancel();
      expect(state()?.lastStatus).toBe("cancelled");
      expect(reports[1]).toContain("工作中修改");
      for (const status of ["failed", "deferred", "succeeded"]) {
        edit("重试稿" + status);
        clock.advance(2);
        await vi.waitFor(() => expect(state()?.lastStatus).toBe(status));
        expect(reports.at(-1)).toContain("上次稿");
        expect(reports.at(-1)).toContain("重试稿" + status);
      }
      expect(state()?.baseline?.chapters[0].paragraphs).toEqual(["重试稿succeeded"]);
    } finally { store.close(); }
  });

  it("delivers the saved diff in the first model request after reopening SQLite", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "hobbes-cruise-")), "project.sqlite");
    const first = new SqliteStore(path);
    const project = first.createProject({ template: "single", projectTitle: "湖" });
    const id = project.project.id, doc = project.documents[0];
    first.saveDocument(doc.id, manuscript("玄离开了"), doc.revision);
    first.saveCruiseTaskState({ projectId: id, taskId: memoryMaintenanceTask.id, taskVersion: 7,
      lastStatus: "succeeded", baseline: cruiseBaseline(first.getProject(id)) });
    first.close();
    const store = new SqliteStore(path);
    try {
      const provider = new FakeProvider([toolCallEvents("done", "finish_memory_maintenance", {})]);
      const runtime = new AgentRuntime({ provider, executionJournal: store, tools: [],
        contextContributors: createProjectContextContributors(createStoreProjectReader(store)) });
      const task = createMemoryMaintenanceCruiseTask(runtime, new MemoryService(store));
      const clock = new TestClock();
      const controller = new CruiseController(store, [task], { pauseMs: 1, cooldownMs: 1, longWorkMs: 1000, maxRunsPerSession: 1 }, clock);
      await controller.activate(id);
      await controller.updateSettings(id, "quiet", true);
      store.saveDocument(doc.id, manuscript("玄回来了"), store.getProject(id).documents[0].revision);
      controller.noteSuccessfulSave(id, doc.id);
      clock.advance(2);
      await vi.waitFor(() => expect(store.getCruiseTaskState(id, task.id)?.lastStatus).toBe("no-change"));
      const input = JSON.stringify(provider.requests[0].messages);
      expect(input).toMatch(/旧稿.*玄离开了.*新稿.*玄回来了/);
    } finally { store.close(); }
  });
});

describe("cruising foundation", () => {
  it.each(["memory", "sqlite"])("checks active-project recovery without loading content using %s", (kind) => {
    const store = kind === "memory" ? new MemoryStore() : new SqliteStore(":memory:", { seed: true });
    try {
      const project = store.getProject(store.listProjects()[0].id);
      const doc = project.documents[0];
      expect(store.recoveryDocumentIds(project.project.id)).toEqual([]);
      store.saveDocumentRecovery(doc.id, doc.revision, doc.content);
      expect(store.recoveryDocumentIds(project.project.id)).toEqual([doc.id]);
      expect(store.recoveryDocumentIds("different-project")).toEqual([]);
      store.deleteDocumentRecovery(doc.id);
      expect(store.recoveryDocumentIds(project.project.id)).toEqual([]);
    } finally { store.close(); }
  });
  it("never loads manuscript content to check save-time admission and resumes an eligible timer after a model refresh", async () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    const clock = new TestClock();
    const controller = new CruiseController(store, [], undefined, clock);
    await controller.activate(projectId);
    const getProject = vi.spyOn(store, "getProject");
    for (let i = 0; i < 20; i++) controller.noteSuccessfulSave(projectId, "chapter-a");
    expect(getProject).not.toHaveBeenCalled();
    await controller.updateSettings(projectId, "quiet", true);
    expect(clock.timers.size).toBe(1);
    controller.modelChanged();
    expect(clock.timers.size).toBe(1);
    for (let i = 0; i < 20; i++) controller.noteSuccessfulSave(projectId, "chapter-a");
    expect(getProject).not.toHaveBeenCalled();
  });
  it("keeps interactive admission usable when cruise status persistence fails", async () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    store.updateCruiseSettings(projectId, "quiet", true);
    const controller = new CruiseController(store, [], undefined, new TestClock());
    vi.spyOn(store, "saveCruiseState").mockImplementation(() => { throw new Error("disk failure"); });
    await controller.beginInteractive(projectId);
    expect(() => controller.endInteractive(projectId)).not.toThrow();
    await controller.beginInteractive(projectId);
    controller.endInteractive(projectId);
  });

  it("contains timer-time storage failures and resumes only after another successful save", async () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    const clock = new TestClock();
    const run = vi.fn(async () => "no-change" as const);
    const controller = new CruiseController(store, [{ id: "memory", version: 1, activity: "reading", shouldRun: () => true, run }], undefined, clock);
    await controller.activate(projectId);
    await controller.updateSettings(projectId, "quiet", true);
    controller.noteSuccessfulSave(projectId, "chapter-a");
    const load = vi.spyOn(store, "getProject").mockImplementationOnce(() => { throw new Error("snapshot unavailable"); });
    clock.advance(15_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(run).not.toHaveBeenCalled();
    expect(clock.timers.size).toBe(0);
    load.mockRestore();
    controller.noteSuccessfulSave(projectId, "chapter-a");
    expect(clock.timers.size).toBe(1);
    await controller.deactivate(projectId);
  });

  it("isolates diagnostic and status observers from writing and interaction admission", async () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    const clock = new TestClock();
    const controller = new CruiseController(store, [], undefined, clock, () => { throw new Error("diagnostics unavailable"); });
    await controller.activate(projectId);
    expect(() => controller.subscribe(() => { throw new Error("renderer gone"); })).not.toThrow();
    await controller.updateSettings(projectId, "quiet", true);
    expect(() => controller.noteSuccessfulSave(projectId, "chapter-a")).not.toThrow();
    await controller.beginInteractive(projectId);
    expect(() => controller.endInteractive(projectId)).not.toThrow();
    await controller.deactivate(projectId);
  });

  it("defaults each project to off and requires the first privacy and cost confirmation", () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    expect(store.getCruiseSettings(projectId).mode).toBe("off");
    expect(store.getCruiseSettings(projectId).intervalMinutes).toBe(5);
    expect(() => store.updateCruiseSettings(projectId, "quiet")).toThrow("confirmation");
    const enabled = store.updateCruiseSettings(projectId, "quiet", true);
    expect(enabled.confirmedAt).toBeTruthy();
    expect(store.updateCruiseSettings(projectId, "off").confirmedAt).toBe(enabled.confirmedAt);
    expect(store.updateCruiseSettings(projectId, "quiet").mode).toBe("quiet");
  });

  it("persists settings and task checkpoints in SQLite without persisting an invocation", () => {
    const path = join(mkdtempSync(join(tmpdir(), "hobbes-cruise-")), "hobbes.sqlite");
    const first = new SqliteStore(path, { seed: true });
    const projectId = first.listProjects()[0].id;
    first.updateCruiseSettings(projectId, "quiet", true, 9);
    first.saveCruiseState({ projectId, lastStatus: "succeeded", sessionRunCount: 1, nextEligibleAt: "2026-09-04T12:00:00.000Z" });
    first.saveCruiseTaskState({ projectId, taskId: "memory", taskVersion: 1, lastStatus: "succeeded", lastSourceFingerprint: "abc" });
    first.close();
    const second = new SqliteStore(path);
    expect(second.getCruiseSettings(projectId)).toMatchObject({ mode: "quiet", intervalMinutes: 9, confirmedAt: expect.any(String) });
    expect(second.getCruiseState(projectId)).toMatchObject({ lastStatus: "succeeded", sessionRunCount: 1 });
    expect(second.getCruiseTaskState(projectId, "memory")).toMatchObject({ taskVersion: 1, lastSourceFingerprint: "abc" });
    expect(second.listInvocations(projectId)).toEqual([]);
    second.close();
  });

  it("does not run while off or before a successful save, and checkpoints one bounded task", async () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    const clock = new TestClock();
    const run = vi.fn(async () => "no-change" as const);
    const task: CruiseTask = { id: "memory", version: 1, activity: "reading", shouldRun: () => true, run };
    const controller = new CruiseController(store, [task], { pauseMs: 10, cooldownMs: 100, longWorkMs: 50, maxRunsPerSession: 2 }, clock);
    await controller.activate(projectId);
    clock.advance(20);
    expect(run).not.toHaveBeenCalled();
    controller.updateSettings(projectId, "quiet", true);
    clock.advance(20);
    expect(run).not.toHaveBeenCalled();
    controller.noteSuccessfulSave(projectId, "chapter-a");
    clock.advance(10);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(store.getCruiseTaskState(projectId, "memory")).toMatchObject({ lastStatus: "no-change" });
  });

  it("keeps cruising paused when the computer wakes while locked", async () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    const clock = new TestClock();
    const controller = new CruiseController(store, [], undefined, clock);
    await controller.activate(projectId);
    await controller.updateSettings(projectId, "quiet", true);
    controller.noteSuccessfulSave(projectId, "chapter-a");
    controller.setSystemBlock("locked", true);
    controller.setSystemBlock("suspended", true);
    controller.setSystemBlock("suspended", false);
    expect(clock.timers.size).toBe(0);
    controller.setSystemBlock("locked", false);
    expect(clock.timers.size).toBe(1);
  });

  it("withdraws queued admission after a save failure and deactivates cleanly", async () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    const clock = new TestClock();
    const run = vi.fn(async () => "no-change" as const);
    const controller = new CruiseController(store, [{ id: "memory", version: 1, activity: "reading", shouldRun: () => true, run }], { pauseMs: 10, cooldownMs: 100, longWorkMs: 50, maxRunsPerSession: 2 }, clock);
    await controller.activate(projectId);
    await controller.updateSettings(projectId, "quiet", true);
    controller.noteSuccessfulSave(projectId, "chapter-a");
    controller.noteSaveFailure(projectId, "chapter-a");
    controller.noteSuccessfulSave(projectId, "chapter-b");
    clock.advance(20);
    expect(run).not.toHaveBeenCalled();
    controller.noteSuccessfulSave(projectId, "chapter-a");
    expect(clock.timers.size).toBe(1);
    await controller.deactivate(projectId);
    clock.advance(20);
    expect(run).not.toHaveBeenCalled();
    await controller.activate(projectId);
    await controller.beginInteractive(projectId);
    await controller.deactivate(projectId);
    await controller.activate(projectId);
    await expect(controller.beginInteractive(projectId)).resolves.toBeUndefined();
    controller.endInteractive(projectId);
  });

  it("rechecks cooldown and the per-session run cap without forming an Agent loop", async () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    const clock = new TestClock();
    const run = vi.fn(async () => "no-change" as const);
    const controller = new CruiseController(store, [{ id: "memory", version: 1, activity: "reading", shouldRun: () => true, run }], { pauseMs: 5, cooldownMs: 20, longWorkMs: 50, maxRunsPerSession: 2 }, clock);
    await controller.activate(projectId);
    await controller.updateSettings(projectId, "quiet", true);
    controller.noteSuccessfulSave(projectId, "chapter-a");
    clock.advance(5);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(store.getCruiseState(projectId).lastStatus).toBe("waiting"));
    clock.advance(19);
    expect(run).toHaveBeenCalledTimes(1);
    clock.advance(1);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    clock.advance(100);
    expect(run).toHaveBeenCalledTimes(2);
    expect(store.getCruiseState(projectId).sessionRunCount).toBe(2);
  });

  it("reschedules a waiting cruise from the previous completion when its alarm changes", async () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    const clock = new TestClock();
    const controller = new CruiseController(store, [], { pauseMs: 5, longWorkMs: 50, maxRunsPerSession: 2 }, clock);
    await controller.activate(projectId);
    await controller.updateSettings(projectId, "quiet", true);
    controller.noteSuccessfulSave(projectId, "chapter-a");
    store.saveCruiseState({
      ...store.getCruiseState(projectId),
      lastCompletedAt: new Date(clock.now()).toISOString(),
      nextEligibleAt: new Date(clock.now() + 5 * 60_000).toISOString()
    });

    await controller.updateSettings(projectId, "quiet", false, 12);

    expect(store.getCruiseSettings(projectId).intervalMinutes).toBe(12);
    expect(store.getCruiseState(projectId).nextEligibleAt).toBe(new Date(clock.now() + 12 * 60_000).toISOString());
  });

  it("preempts a running task and waits for cleanup before interactive work proceeds", async () => {
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    const clock = new TestClock();
    let releaseCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    let aborted = false;
    const task: CruiseTask = {
      id: "memory", version: 1, activity: "reading", shouldRun: () => true,
      run: (_project, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => {
        aborted = true;
        void cleanup.then(() => reject(signal.reason));
      }, { once: true }))
    };
    const controller = new CruiseController(store, [task], { pauseMs: 1, cooldownMs: 100, longWorkMs: 50, maxRunsPerSession: 2 }, clock);
    await controller.activate(projectId);
    controller.updateSettings(projectId, "quiet", true);
    controller.noteSuccessfulSave(projectId, "chapter-a");
    clock.advance(1);
    const preemption = controller.beginInteractive(projectId);
    await Promise.resolve();
    expect(aborted).toBe(true);
    let finished = false;
    void preemption.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    releaseCleanup();
    await preemption;
    expect(finished).toBe(true);
    expect(store.getCruiseState(projectId).lastStatus).toBe("cancelled");
  });

  it("uses a static Memory task seam and fingerprints only persisted project sources", () => {
    expect(memoryMaintenanceTask.id).toBe("cruise-memory-maintenance");
    const prompt = memoryMaintenanceTask.instructions.map((section) => section.text).join("\n");
    expect(prompt).toContain("待确认");
    expect(prompt).toContain("不要用“未决”“待定”等标题或分类");
    expect(prompt).not.toContain("未决问题等具体记忆内容");
    expect(memoryMaintenanceTask.tools.map((tool) => tool.toolName)).toContain("commit_memory_changes");
    const store = new MemoryStore();
    const projectId = store.listProjects()[0].id;
    const first = sourceFingerprint(store.getProject(projectId));
    const document = store.getProject(projectId).documents[0];
    store.saveDocument(document.id, { schemaVersion: 1, value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "湖" }] }] } }, document.revision);
    expect(sourceFingerprint(store.getProject(projectId))).not.toBe(first);
  });

  it("runs whole-Memory maintenance as one invocation with one atomic multi-file commit", async () => {
    const store = new MemoryStore();
    const project = store.openProject();
    const memory = new MemoryService(store);
    const reader = createStoreProjectReader(store);
    const provider = new FakeProvider([
      toolCallEvents("list", "list_memory_files", {}),
      multiCalls([
        { callId: "read-root", toolName: "read_memory_file", input: { path: "MEMORY.md" } }
      ]),
      multiCalls([
        { callId: "write-root", toolName: "write_memory_file", input: { path: "MEMORY.md", content: "# Project Memory\n\n- [结构](structure.md)\n" } },
        { callId: "write-topic", toolName: "write_memory_file", input: { path: "structure.md", content: "---\nname: 结构\n---\n\n叙述暂时保持隐瞒。" } }
      ]),
      toolCallEvents("commit", "commit_memory_changes", {}),
      toolCallEvents("finish", "finish_memory_maintenance", {})
    ]);
    const runtime = new AgentRuntime({
      provider,
      tools: [...createProjectReadTools(reader), ...createMemoryTools(memory)] as ToolDefinition<unknown, unknown>[],
      contextContributors: createProjectContextContributors(reader),
      executionJournal: new MemoryExecutionJournal()
    });
    const result = await createMemoryMaintenanceCruiseTask(runtime, memory).run(project, new AbortController().signal, () => undefined);
    expect(result).toBe("succeeded");
    const files = store.getMemoryDirectory(project.project.id).files;
    expect(files.map((file) => file.path)).toEqual(["MEMORY.md", "structure.md"]);
    expect(files.find((file) => file.path === "structure.md")?.content).toContain("叙述暂时保持隐瞒");
  });

  it("reports Memory persistence failure as failed and discards the private workspace", async () => {
    const store = new MemoryStore();
    const project = store.openProject();
    const memory = new MemoryService({
      getMemoryDirectory: (projectId) => store.getMemoryDirectory(projectId),
      commitMemoryChanges: () => { throw new Error("disk full"); }
    });
    const reader = createStoreProjectReader(store);
    const provider = new FakeProvider([
      toolCallEvents("read", "read_memory_file", { path: "MEMORY.md" }),
      toolCallEvents("write", "write_memory_file", { path: "MEMORY.md", content: "# Project Memory\n\n- Existing note\n" }),
      toolCallEvents("commit", "commit_memory_changes", {}),
      toolCallEvents("finish", "finish_memory_maintenance", {})
    ]);
    const runtime = new AgentRuntime({
      provider,
      tools: [...createProjectReadTools(reader), ...createMemoryTools(memory)] as ToolDefinition<unknown, unknown>[],
      contextContributors: createProjectContextContributors(reader),
      executionJournal: new MemoryExecutionJournal()
    });
    await expect(createMemoryMaintenanceCruiseTask(runtime, memory).run(project, new AbortController().signal, () => undefined)).resolves.toBe("failed");
    expect(() => memory.hasAnyStaged("missing", project.project.id)).toThrow("没有可用的 Memory workspace");
    expect(store.getMemoryDirectory(project.project.id).files).toEqual(project.memory.files);
  });
});

function multiCalls(calls: Array<{ callId: string; toolName: string; input: unknown }>): ProviderEvent[] {
  return [
    { type: "response-start" },
    ...calls.flatMap((call, index): ProviderEvent[] => [
      { type: "block-start", index, block: "tool-call" },
      { type: "tool-call-start", index, callId: call.callId, toolName: call.toolName },
      { type: "tool-arguments-delta", index, raw: JSON.stringify(call.input) },
      { type: "block-end", index }
    ]),
    { type: "response-end", finishReason: "tool_calls" }
  ];
}
