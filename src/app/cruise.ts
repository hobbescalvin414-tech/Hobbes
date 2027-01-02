import { createHash } from "node:crypto";
import type { CruiseBaseline, CruiseMode, CruiseState, CruiseStatus, CruiseStatusView, CruiseTaskState } from "../domain/cruise";
import { cruiseBaseline, cruiseDiff } from "./cruiseDiff";
import type { ProjectData } from "../domain/project";
import { maintenanceTask, memoryMaintenanceTask } from "../runtime/cruiseTasks";
import type { GraphPlan, GraphService } from "./graphService";
import type { MaintenanceInput } from "../shared/story";
import type { AgentRuntime } from "../runtime/runtime";
import type { RuntimeActivityEvent } from "../runtime/types";
import type { Store } from "../storage/Store";
import type { MemoryService } from "./memory/MemoryService";
import type { JsonValue } from "../shared/json";

export type CruiseDebugEvent = {
  occurredAt: string;
  projectId: string;
  type: string;
  summary: string;
  invocationId?: string;
  level?: "info" | "warning" | "error";
  detail?: JsonValue;
};

export type CruiseDebugSink = (event: CruiseDebugEvent) => void;

export type CruiseTask = {
  id: string;
  version: number;
  activity: CruiseStatusView["activity"];
  shouldRun(project: ProjectData, lastRun?: CruiseTaskState): boolean;
  trackChanges?: boolean;
  run(project: ProjectData, signal: AbortSignal, onActivity: (event: RuntimeActivityEvent) => void, changes?: string): Promise<"succeeded" | "no-change" | "deferred" | "failed">;
};

type Timing = {
  pauseMs: number;
  cooldownMs?: number;
  longWorkMs: number;
  maxRunsPerSession: number;
  maxProfileRunsPerSession?: number;
};

const DEFAULT_TIMING: Timing = {
  pauseMs: 15_000,
  longWorkMs: 60_000,
  maxRunsPerSession: 12
};

type Clock = { now(): number; setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>; clearTimeout(handle: ReturnType<typeof setTimeout>): void };

export class CruiseController {
  private activeProjectId: string | null = null;
  private interactiveProjectId: string | null = null;
  private readonly systemBlocks = new Set<"locked" | "suspended">();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private profileTimer: ReturnType<typeof setTimeout> | null = null;
  private longTimer: ReturnType<typeof setTimeout> | null = null;
  private running: { projectId: string; controller: AbortController; done: Promise<void> } | null = null;
  private supplement?: { projectId: string; controller: AbortController; done: Promise<void> };
  private readonly attempts = new Map<string, { count: number; next: number }>();
  // An idle window is opened by author input, never by completing a background task.
  private readonly pendingProfiles = new Map<string, number>();
  private inputSequence = 0;
  private readonly savedProjects = new Set<string>();
  private readonly failedDocuments = new Map<string, Set<string>>();
  private readonly initializedProjects = new Set<string>();
  private readonly listeners = new Set<(status: CruiseStatusView) => void>();

  constructor(
    private readonly store: Store,
    private readonly tasks: readonly CruiseTask[],
    private readonly timing: Timing = DEFAULT_TIMING,
    private readonly clock: Clock = { now: Date.now, setTimeout, clearTimeout },
    private readonly debug?: CruiseDebugSink,
    private readonly modelAdmission: (confirmedAt?: string) => boolean = () => true,
    private readonly observe?: (data: ProjectData, signal: AbortSignal) => Promise<boolean>,
    private readonly pendingReview?: (id:string)=>boolean
  ) {}

  async activate(projectId: string | null): Promise<void> {
    if (this.activeProjectId === projectId) return;
    this.activeProjectId = projectId;
    await this.cancel("Project changed");
    if (projectId) {
      this.log(projectId, "scheduler.project-activated", "巡航调度已连接当前项目");
      try {
        if (!this.initializedProjects.has(projectId)) {
          const state = this.store.getCruiseState(projectId);
          this.store.saveCruiseState({ ...state, lastStatus: this.store.getCruiseSettings(projectId).mode === "off" ? "disabled" : "idle", sessionRunCount: 0 });
          this.initializedProjects.add(projectId);
        }
        this.emit(this.view(projectId));
        if (this.reviewWaiting(projectId)) this.scheduleProfile(projectId);
      } catch {
        this.schedulingFailed(projectId);
      }
    }
  }

  subscribe(listener: (status: CruiseStatusView) => void): () => void {
    this.listeners.add(listener);
    if (this.activeProjectId) {
      try { listener(this.view(this.activeProjectId)); } catch { /* Optional status projection. */ }
    }
    return () => this.listeners.delete(listener);
  }

  settings(projectId: string) {
    const settings = this.store.getCruiseSettings(projectId);
    return this.modelAdmission(settings.confirmedAt) ? settings : { ...settings, mode: "off" as const, confirmedAt: undefined };
  }

  modelChanged(): void {
    this.supplement?.controller.abort();
    this.clearTimer();
    if (this.activeProjectId) {
      try { this.emit(this.view(this.activeProjectId)); } catch { /* Optional status projection. */ }
      this.schedule(this.activeProjectId);
    }
  }

  async updateSettings(projectId: string, mode: CruiseMode, confirmed = false, intervalMinutes?: number) {
    if (mode === "quiet" && !confirmed && !this.modelAdmission(this.store.getCruiseSettings(projectId).confirmedAt)) {
      throw new Error("请重新开启巡航。");
    }
    const settings = this.store.updateCruiseSettings(projectId, mode, confirmed, intervalMinutes);
    this.log(projectId, "scheduler.settings-updated", `巡航设置为${mode === "quiet" ? "安静巡航" : "关闭"}`, {
      mode,
      intervalMinutes: settings.intervalMinutes
    });
    if (mode === "off") {
      if (this.savedProjects.has(projectId)) this.pendingProfiles.set(projectId, ++this.inputSequence);
      await this.cancel("Cruising was turned off", projectId);
      this.saveState(projectId, "disabled");
    } else {
      const state = this.store.getCruiseState(projectId);
      const nextEligibleAt = intervalMinutes !== undefined && state.lastCompletedAt
        ? new Date(Date.parse(state.lastCompletedAt) + settings.intervalMinutes * 60_000).toISOString()
        : state.nextEligibleAt;
      this.store.saveCruiseState({ ...state, lastStatus: "idle", nextEligibleAt });
      this.emit(this.view(projectId));
      if (projectId === this.activeProjectId && (this.savedProjects.has(projectId) || this.reviewWaiting(projectId))) this.schedule(projectId);
    }
    return settings;
  }

  status(projectId: string): CruiseStatusView { return this.view(projectId); }

  noteSuccessfulSave(projectId: string, documentId: string): void {
    if (this.supplement?.projectId === projectId) this.supplement.controller.abort();
    this.pendingProfiles.set(projectId, ++this.inputSequence);
    this.savedProjects.add(projectId);
    const failed = this.failedDocuments.get(projectId);
    failed?.delete(documentId);
    if (failed?.size === 0) this.failedDocuments.delete(projectId);
    this.log(projectId, "scheduler.save-observed", "检测到正文保存成功");
    if (projectId !== this.activeProjectId) return;
    this.schedule(projectId);
  }

  noteProfileInput(projectId: string): void {
    if (!this.observe) return;
    this.pendingProfiles.set(projectId, ++this.inputSequence);
    if (projectId === this.activeProjectId && !this.running && !this.timer) this.scheduleProfile(projectId);
  }

  private scheduleProfile(projectId: string): void {
    if (!this.canObserve(projectId,true) || (!this.savedProjects.has(projectId) && !this.reviewWaiting(projectId))) return;
    if (this.profileTimer) this.clock.clearTimeout(this.profileTimer);
    const sequence = this.pendingProfiles.get(projectId);
    this.profileTimer = this.clock.setTimeout(() => {
      this.profileTimer = null;
      const start = () => {
        if ((!this.timer || this.reviewWaiting(projectId)) && sequence === this.pendingProfiles.get(projectId)) this.observeOnce(projectId);
      };
      if (this.supplement) void this.supplement.done.then(start);
      else start();
    }, Math.max(this.timing.pauseMs,(this.attempts.get(projectId)?.next ?? 0)-this.clock.now()));
  }

  noteSaveFailure(projectId: string, documentId: string): void {
    if (this.supplement?.projectId === projectId) this.supplement.controller.abort();
    const failed = this.failedDocuments.get(projectId) ?? new Set<string>();
    failed.add(documentId);
    this.failedDocuments.set(projectId, failed);
    this.log(projectId, "scheduler.save-blocked", "正文保存失败，暂停新巡航", undefined, "warning");
    if (projectId === this.activeProjectId) {
      this.clearTimer();
      if (!this.running) {
        try { this.saveState(projectId, "idle"); } catch { this.schedulingFailed(projectId); }
      }
    }
  }

  async deactivate(projectId: string): Promise<void> {
    if (projectId !== this.activeProjectId) return;
    this.clearTimer();
    this.activeProjectId = null;
    if (this.interactiveProjectId === projectId) this.interactiveProjectId = null;
    await this.cancel("Project closed", projectId);
  }

  async beginInteractive(projectId: string): Promise<void> {
    if (this.interactiveProjectId) throw new Error("Interactive work is already active");
    this.interactiveProjectId = projectId;
    this.log(projectId, "scheduler.interactive-started", "交互任务开始，抢占巡航");
    try {
      if (this.store.getCruiseSettings(projectId).mode === "quiet") this.saveState(projectId, "preempting");
    } catch {
      // A status update must not prevent an author-requested interaction.
    }
    try {
      await this.cancel("Interactive work preempted cruising");
    } catch (cause) {
      if (this.interactiveProjectId === projectId) this.interactiveProjectId = null;
      throw cause;
    }
  }

  endInteractive(projectId: string): void {
    if (this.interactiveProjectId !== projectId) return;
    this.interactiveProjectId = null;
    this.log(projectId, "scheduler.interactive-ended", "交互任务结束，恢复巡航调度");
    try {
      if (this.store.getCruiseSettings(projectId).mode === "quiet") {
        this.emit(this.view(projectId, "resuming"));
        if (this.savedProjects.has(projectId) || this.reviewWaiting(projectId)) this.schedule(projectId);
      }
    } catch {
      // Interactive work is already released; retry scheduling on the next save.
    }
  }

  setSystemBlock(reason: "locked" | "suspended", blocked: boolean): void {
    const wasBlocked = this.systemBlocks.size > 0;
    if (blocked) this.systemBlocks.add(reason);
    else this.systemBlocks.delete(reason);
    if (wasBlocked === (this.systemBlocks.size > 0)) return;
    if (blocked) {
      void this.cancel("System is unavailable for background work");
      if (this.activeProjectId) {
        try { this.saveState(this.activeProjectId, "idle"); } catch { this.schedulingFailed(this.activeProjectId); }
      }
    }
    else if (this.activeProjectId) this.schedule(this.activeProjectId);
  }

  async cancel(reason = "Cruising cancelled", projectId?: string): Promise<void> {
    if (projectId && projectId !== this.activeProjectId && projectId !== this.running?.projectId && projectId !== this.supplement?.projectId) return;
    this.clearTimer();
    const running = this.running;
    if (this.supplement && (!projectId || this.supplement.projectId === projectId)) {
      this.supplement.controller.abort();
      await this.supplement.done;
    }
    if (!running || (projectId && running.projectId !== projectId)) return;
    this.log(running.projectId, "scheduler.invocation-cancelling", `取消巡航：${reason}`, undefined, "warning");
    running.controller.abort(new Error(reason));
    await running.done.catch(() => undefined);
  }

  private schedule(projectId: string): void {
    this.clearTimer();
    try {
      const state = this.eligibleState(projectId, true);
      if (!state) return;
      if (!this.savedProjects.has(projectId) || state.sessionRunCount >= this.timing.maxRunsPerSession) {
        this.scheduleProfile(projectId);
        return;
      }
      const cooldownDelay = state.nextEligibleAt ? Math.max(0, Date.parse(state.nextEligibleAt) - this.clock.now()) : 0;
      const delayMs = Math.max(this.timing.pauseMs, cooldownDelay);
      this.saveState(projectId, "waiting");
      this.log(projectId, "scheduler.waiting", `巡航将在 ${formatDelay(delayMs)} 后检查`, {
        delayMs,
        nextEligibleAt: state.nextEligibleAt ?? null
      });
      this.timer = this.clock.setTimeout(() => {
        void this.runNext(projectId).catch(() => this.schedulingFailed(projectId));
      }, delayMs);
    } catch {
      this.schedulingFailed(projectId);
    }
  }

  private schedulingFailed(projectId: string): void {
    if (this.activeProjectId === projectId) this.clearTimer();
    this.log(projectId, "scheduler.unavailable", "巡航暂不可用，正文仍可编辑和保存", undefined, "warning");
  }

  private reviewWaiting(projectId:string) {
    try { return this.pendingReview?.(projectId) ?? false; } catch { return false; }
  }

  private canObserve(projectId: string, scheduling=false): boolean {
    const budget = this.attempts.get(projectId);
    return !!this.observe && (this.pendingProfiles.has(projectId) || this.reviewWaiting(projectId))
      && (budget?.count ?? 0) < (this.timing.maxProfileRunsPerSession ?? DEFAULT_TIMING.maxRunsPerSession)
      && (scheduling || (budget?.next ?? 0) <= this.clock.now());
  }

  private observeOnce(projectId: string): void {
    if (this.supplement || !this.canObserve(projectId)) return;
    const sequence = this.pendingProfiles.get(projectId);
    const budget = this.attempts.get(projectId) ?? { count: 0, next: 0 };
    const controller = new AbortController();
    const done = Promise.resolve().then(async () => {
      if (controller.signal.aborted || !this.eligibleState(projectId, true)
        || sequence !== this.pendingProfiles.get(projectId)) return;
      this.pendingProfiles.delete(projectId);
      const reviewing = this.reviewWaiting(projectId);
      const changed = await this.observe!(this.store.getProject(projectId), controller.signal);
      if ((changed || reviewing) && !controller.signal.aborted) budget.count++;
    }).catch(() => {
      if (!controller.signal.aborted) {
        budget.count++;
        budget.next = this.clock.now() + 60000;
      }
    }).finally(() => {
      this.attempts.set(projectId, budget);
      if (this.supplement?.controller === controller) this.supplement = undefined;
      if (!controller.signal.aborted && this.reviewWaiting(projectId) && this.activeProjectId===projectId) this.scheduleProfile(projectId);
    });
    this.supplement = { projectId, controller, done };
  }

  private async runNext(projectId: string): Promise<void> {
    this.timer = null;
    if (this.supplement) {
      this.supplement.controller.abort();
      await this.supplement.done;
      if (this.timer) return;
    }
    const state = this.eligibleState(projectId);
    const ready = !state?.nextEligibleAt || Date.parse(state.nextEligibleAt) <= this.clock.now();
    if (!state || !ready) {
      if (projectId === this.activeProjectId) this.saveState(projectId, this.store.getCruiseSettings(projectId).mode === "off" ? "disabled" : "idle");
      return;
    }
    const project = this.store.getProject(projectId);
    const inputAtStart = this.pendingProfiles.get(projectId);
    let previous: CruiseTaskState | undefined;
    const task = this.tasks.find(candidate => {
      previous = this.store.getCruiseTaskState(projectId, candidate.id);
      return candidate.shouldRun(project, previous);
    });
    if (!task) {
      this.log(projectId, "scheduler.no-task", "没有需要执行的巡航任务");
      this.saveState(projectId, "idle");
      this.observeOnce(projectId);
      return;
    }
    const baseline = task.trackChanges ? cruiseBaseline(project, previous?.baseline) : undefined;
    const changes = baseline && cruiseDiff(previous?.baseline, baseline);
    const startedAt = new Date(this.clock.now()).toISOString();
    this.store.saveCruiseState({ ...state, lastStatus: "running", lastStartedAt: startedAt, sessionRunCount: state.sessionRunCount + 1 });
    this.store.saveCruiseTaskState({ projectId, taskId: task.id, taskVersion: task.version, lastStatus: "running", lastStartedAt: startedAt });
    this.log(projectId, "scheduler.invocation-started", `开始巡航任务：${task.id}`, { taskId: task.id, taskVersion: task.version });
    this.emit(this.view(projectId, task.activity));
    const controller = new AbortController();
    let runtimeInvocationId: string | undefined;
    const promise = task.run(project, controller.signal, (event) => {
      if (event.type === "invocation/started") runtimeInvocationId = event.invocationId;
      this.projectRuntimeActivity(projectId, event);
    }, changes);
    const done = promise.then(status => this.complete(project, task, controller.signal.aborted ? "cancelled" : status,
      startedAt, runtimeInvocationId, baseline)).catch((cause) => {
      const cancelled = controller.signal.aborted || (cause instanceof Error && cause.message.toLowerCase().includes("cancel"));
      this.complete(project, task, cancelled ? "cancelled" : "failed", startedAt, runtimeInvocationId);
    }).finally(() => {
      if (this.running?.done === done) this.running = null;
      this.clearLongTimer();
      if (!this.interactiveProjectId && this.activeProjectId === projectId && this.savedProjects.has(projectId)) this.schedule(projectId);
    });
    this.running = { projectId, controller, done };
    this.longTimer = this.clock.setTimeout(() => {
      try { this.emit(this.view(projectId, "thinking")); } catch { /* Optional activity projection. */ }
    }, this.timing.longWorkMs);
    await done;
    if (!controller.signal.aborted && inputAtStart === this.pendingProfiles.get(projectId)) this.observeOnce(projectId);
  }

  private complete(project: ProjectData, task: CruiseTask, status: CruiseStatus, startedAt: string, invocationId?: string, baseline?: CruiseBaseline): void {
    const completedAt = new Date(this.clock.now()).toISOString();
    const success = status === "succeeded" || status === "no-change";
    this.store.saveCruiseTaskState({
      projectId: project.project.id, taskId: task.id, taskVersion: task.version,
      lastSourceFingerprint: success ? sourceFingerprint(project) : undefined,
      baseline: success ? baseline : undefined,
      lastStatus: status, lastStartedAt: startedAt, lastCompletedAt: completedAt
    });
    const state = this.store.getCruiseState(project.project.id);
    const intervalMs = this.timing.cooldownMs ?? this.store.getCruiseSettings(project.project.id).intervalMinutes * 60_000;
    this.store.saveCruiseState({ ...state, lastStatus: status, lastCompletedAt: completedAt, nextEligibleAt: new Date(this.clock.now() + intervalMs).toISOString() });
    this.log(
      project.project.id,
      "scheduler.invocation-completed",
      `巡航任务 ${task.id} ${statusLabel(status)}`,
      { taskId: task.id, taskVersion: task.version, status, nextEligibleAt: new Date(this.clock.now() + intervalMs).toISOString() },
      status === "failed" ? "error" : status === "cancelled" ? "warning" : "info",
      invocationId
    );
    this.emit(this.view(project.project.id));
  }

  private eligibleState(projectId: string, includeProfile = false): CruiseState | null {
    // This runs on every manuscript save. Reject cheap gates before touching
    // storage, and never deserialize the manuscript just to schedule a timer.
    if (projectId !== this.activeProjectId || (!this.savedProjects.has(projectId) && !(includeProfile && this.reviewWaiting(projectId)))
      || this.failedDocuments.has(projectId) || this.interactiveProjectId
      || this.systemBlocks.size || this.running) return null;
    const settings = this.store.getCruiseSettings(projectId);
    if (settings.mode !== "quiet" || !this.modelAdmission(settings.confirmedAt)) return null;
    const state = this.store.getCruiseState(projectId);
    return (includeProfile || state.sessionRunCount < this.timing.maxRunsPerSession)
      && this.store.recoveryDocumentIds(projectId).length === 0 ? state : null;
  }

  private saveState(projectId: string, status: CruiseStatus): void {
    const state = this.store.getCruiseState(projectId);
    this.store.saveCruiseState({ ...state, lastStatus: status });
    this.emit(this.view(projectId));
  }

  private projectRuntimeActivity(projectId: string, event: RuntimeActivityEvent): void {
    if (event.type === "tool/requested" && event.activityKey === "project-memory.read") this.emit(this.view(projectId, "remembering"));
    else if (event.type === "tool/requested" && event.activityKey === "project-memory.stage") this.emit(this.view(projectId, "maintaining-memory"));
    else if (event.type === "tool/requested" && event.activityKey === "graph.write") this.emit(this.view(projectId, "thinking"));
    else if (event.type === "tool/requested" && ["manuscript.read", "manuscript.search", "manuscript.stats", "author-annotations.read", "story-info.read", "graph.read"].includes(event.activityKey ?? "")) this.emit(this.view(projectId, "reading"));
    else if (event.type === "provider/requested" || event.type === "context/compacting"
      || (event.type === "provider/progress" && (event.phase === "waiting" || event.phase === "reasoning"))) this.emit(this.view(projectId, "thinking"));
  }

  private view(projectId: string, activity?: CruiseStatusView["activity"]): CruiseStatusView {
    const settings = this.settings(projectId);
    const state = this.store.getCruiseState(projectId);
    const resolved = activity ?? (state.lastStatus === "preempting" ? "preempting" : "sleeping");
    return { ...state, mode: settings.mode, activity: resolved, label: activityLabel(resolved) };
  }

  private emit(status: CruiseStatusView): void {
    for (const listener of this.listeners) {
      try { listener(status); } catch { /* Observers cannot change scheduling or save results. */ }
    }
  }
  private log(projectId: string, type: string, summary: string, detail?: JsonValue, level?: CruiseDebugEvent["level"], invocationId?: string): void {
    try {
      this.debug?.({ occurredAt: new Date(this.clock.now()).toISOString(), projectId, type, summary, detail, level, invocationId });
    } catch { /* Diagnostics are best-effort. */ }
  }
  private clearTimer(): void {
    if (this.timer) this.clock.clearTimeout(this.timer);
    if (this.profileTimer) this.clock.clearTimeout(this.profileTimer);
    this.timer = this.profileTimer = null;
  }
  private clearLongTimer(): void { if (this.longTimer) this.clock.clearTimeout(this.longTimer); this.longTimer = null; }
}

function formatDelay(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.ceil(ms / 1_000))} 秒`;
  return `${Math.ceil(ms / 60_000)} 分钟`;
}

function statusLabel(status: CruiseStatus): string {
  if (status === "succeeded") return "成功";
  if (status === "no-change") return "完成（无需修改）";
  if (status === "deferred") return "推迟";
  if (status === "cancelled") return "取消";
  if (status === "failed") return "失败";
  return status;
}

type Runtime = Pick<AgentRuntime, "start">;
type Activity = (event: RuntimeActivityEvent) => void;

export function createMemoryMaintenanceCruiseTask(runtime: Runtime, memory: MemoryService, graphs?: GraphService,
  semantic?: {capture(data:ProjectData,previous?:CruiseBaseline):void}): CruiseTask {
  const version = Number(memoryMaintenanceTask.version);
  return {
    id: memoryMaintenanceTask.id,
    trackChanges: true,
    version,
    activity: "reading",
    shouldRun(project, lastRun) {
      const fingerprint = sourceFingerprint(project);
      if (semantic && lastRun?.lastSourceFingerprint!==fingerprint) {
        try { semantic.capture(project,lastRun?.baseline); } catch { /* Direct review remains available. */ }
      }
      const plan = graphs?.cruisePlan(project.project.id, fingerprint);
      if (plan?.missing.length) return true;
      if (plan?.skipped && lastRun?.lastStatus === "failed") return false;
      return lastRun?.taskVersion !== version || lastRun.lastSourceFingerprint !== fingerprint;
    },
    async run(project, signal, onActivity, changes) {
      const projectId = project.project.id;
      const fingerprint = sourceFingerprint(project);
      const plan = graphs?.cruisePlan(projectId, fingerprint);
      for (const kind of plan?.missing ?? []) graphs?.recordAttempt(projectId, kind, fingerprint);
      try {
        return await maintain(runtime, memory, graphs, project, signal, onActivity, plan, undefined, changes);
      } finally {
        if (signal.aborted) {
          for (const kind of plan?.missing ?? []) graphs?.recordAttempt(projectId, kind);
        }
      }
    }
  };
}

export async function runMaintenance(
  runtime: Runtime, memory: MemoryService, graphs: GraphService, project: ProjectData,
  input: MaintenanceInput, signal: AbortSignal, onActivity?: Activity
): Promise<void> {
  const status = await maintain(runtime, memory, graphs, project, signal, onActivity, graphs.plan(project.project.id, input), input);
  if (status === "failed" || status === "deferred") throw new Error("Memory 修改未保存。");
}

export async function maintain(
  runtime: Runtime, memory: MemoryService, graphs: GraphService | undefined, project: ProjectData,
  signal: AbortSignal, onActivity?: Activity, plan?: GraphPlan, input?: MaintenanceInput, changes?: string,
  focused?: typeof memoryMaintenanceTask
): ReturnType<CruiseTask["run"]> {
  signal.throwIfAborted();
  const projectId = project.project.id;
  const current = project.documents[0];
  if (!current) return "no-change";
  const task = focused ?? (plan ? maintenanceTask(plan) : memoryMaintenanceTask);
  const handle = runtime.start(task, input?.guidance ? { guidance: input.guidance } : changes ? { changes } : {}, {
    projectId, currentDocumentId: current.id, currentDocumentRevision: current.revision,
    structureRevision: project.project.structureRevision, snapshot: project
  });
  const { invocationId } = handle;
  memory.open({ invocationId, projectId, mode: input ? "interactive" : "cruising", base: project.memory });
  const workspace = plan ? graphs?.open(invocationId, projectId, plan) : undefined;
  const unsubscribe = onActivity && handle.subscribe(onActivity);
  const cancel = () => handle.cancel("Maintenance cancelled");
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await handle.result;
    signal.throwIfAborted();
    if (workspace) graphs?.finish(workspace);
    if (input && input.target !== "memory") return workspace?.committed.length ? "succeeded" : "no-change";
    const completion = memory.takeCompletion(invocationId);
    if (completion?.status === "failed" || completion?.status === "deferred") return completion.status;
    if (!completion && memory.hasAnyStaged(invocationId, projectId)) return "deferred";
    if (completion?.status === "committed" || workspace?.committed.length) return "succeeded";
    return "no-change";
  } finally {
    unsubscribe?.();
    signal.removeEventListener("abort", cancel);
    graphs?.close(invocationId);
    memory.close(invocationId);
  }
}

export function sourceFingerprint(project: ProjectData): string {
  return createHash("sha256").update(JSON.stringify({
    structureRevision: project.project.structureRevision,
    storyInfo: [project.storyInfo.revision, project.storyInfo.title, project.storyInfo.description],
    documents: project.documents.map((document) => [document.id, document.revision, document.title, document.order]),
    annotations: project.annotations.map((annotation) => [annotation.id, annotation.documentId, annotation.kind, annotation.text, annotation.anchor]),
  })).digest("hex");
}

function activityLabel(activity: CruiseStatusView["activity"]): string {
  if (activity === "reading") return "Hobbes 正在阅读…";
  if (activity === "remembering") return "正在查阅记忆…";
  if (activity === "maintaining-memory") return "正在整理记忆…";
  if (activity === "thinking") return "Hobbes 还在琢磨……";
  if (activity === "preempting") return "正在暂停巡航…";
  if (activity === "resuming") return "正在恢复巡航…";
  return "Hobbes 正在打盹。";
}
