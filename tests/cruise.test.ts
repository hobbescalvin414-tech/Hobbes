import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CruiseController, sourceFingerprint, type CruiseTask } from "../src/app/cruise";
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
    const { createMemoryMaintenanceCruiseTask } = await import("../src/app/cruise");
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
    const { createMemoryMaintenanceCruiseTask } = await import("../src/app/cruise");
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
