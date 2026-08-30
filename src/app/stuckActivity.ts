import type { RuntimeActivityEvent } from "../runtime/types";
import type { StuckActivity } from "../shared/stuck";

type Timer = ReturnType<typeof setTimeout>;

export type StuckActivityTiming = {
  displayDelayMs: number;
  debounceMs: number;
  minimumVisibleMs: number;
  quietAfterMs: number;
};

const DEFAULT_TIMING: StuckActivityTiming = {
  displayDelayMs: 400,
  debounceMs: 120,
  minimumVisibleMs: 600,
  quietAfterMs: 4_000
};

export class StuckActivityProjector {
  private pending: StuckActivity | null = null;
  private visible: StuckActivity | null = null;
  private visibleAt = 0;
  private displayTimer: Timer | null = null;
  private updateTimer: Timer | null = null;
  private quietTimer: Timer | null = null;
  private finished = false;

  constructor(
    private readonly phase: StuckActivity["phase"],
    private readonly emit: (activity: StuckActivity | null) => void,
    private readonly timing: StuckActivityTiming = DEFAULT_TIMING,
    private readonly now: () => number = Date.now
  ) {}

  accept(event: RuntimeActivityEvent): void {
    if (this.finished) return;
    if (event.type === "invocation/completed") {
      if (event.status === "succeeded") this.finish();
      else this.fail();
      return;
    }
    const activity = projectActivity(this.phase, event);
    if (!activity) return;
    this.pending = activity;
    this.scheduleQuiet();
    if (!this.visible) {
      if (!this.displayTimer) {
        this.displayTimer = setTimeout(() => {
          this.displayTimer = null;
          if (this.pending && !this.finished) this.show(this.pending);
        }, this.timing.displayDelayMs);
      }
      return;
    }
    if (this.visible.status === activity.status) return;
    if (this.updateTimer) clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null;
      if (this.pending && !this.finished) this.show(this.pending);
    }, this.timing.debounceMs);
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.clearTimers();
    if (!this.visible) return;
    const remaining = Math.max(0, this.timing.minimumVisibleMs - (this.now() - this.visibleAt));
    if (remaining === 0) this.hide();
    else this.displayTimer = setTimeout(() => this.hide(), remaining);
  }

  fail(): void {
    this.finished = true;
    this.clearTimers();
    if (this.visible) this.hide();
  }

  private show(activity: StuckActivity): void {
    this.visible = activity;
    this.visibleAt = this.now();
    this.emit(activity);
  }

  private hide(): void {
    this.displayTimer = null;
    this.visible = null;
    this.emit(null);
  }

  private scheduleQuiet(): void {
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => {
      this.quietTimer = null;
      if (this.finished) return;
      const quiet: StuckActivity = { phase: this.phase, status: "still-working", label: "仍在处理中……" };
      this.pending = quiet;
      if (this.visible) this.show(quiet);
    }, this.timing.quietAfterMs);
  }

  private clearTimers(): void {
    if (this.displayTimer) clearTimeout(this.displayTimer);
    if (this.updateTimer) clearTimeout(this.updateTimer);
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.displayTimer = null;
    this.updateTimer = null;
    this.quietTimer = null;
  }
}

export function projectActivity(phase: StuckActivity["phase"], event: RuntimeActivityEvent): StuckActivity | null {
  const status = (() => {
    if (event.type === "context/preparing") {
      if (event.activityKey === "manuscript.focus") return ["reading-selection", "正在整理当前选区……"] as const;
      if (event.activityKey === "manuscript.nearby") return ["reading-chapter", "正在阅读本章……"] as const;
      if (event.activityKey === "author-annotations.read") return ["reading-annotations", "正在查看作者批注……"] as const;
      if (event.activityKey === "project-memory.read") return ["reading-memory", "正在回顾项目理解……"] as const;
      return ["preparing", phase === "question" ? "正在梳理你的问题……" : "正在整理文边标注……"] as const;
    }
    if (event.type === "tool/requested") {
      if (event.activityKey === "manuscript.search") return ["searching-manuscript", "正在查找相关段落……"] as const;
      if (event.activityKey === "manuscript.read" || event.activityKey === "manuscript.stats") {
        return ["reading-manuscript", "正在阅读正文……"] as const;
      }
      if (event.activityKey === "author-annotations.read") return ["reading-annotations", "正在查看作者批注……"] as const;
      if (event.activityKey === "project-memory.read") return ["reading-memory", "正在回顾项目理解……"] as const;
    }
    if (event.type === "context/reducing" || event.type === "context/compacting") return ["organizing-context", "正在整理已有信息……"] as const;
    if (event.type === "provider/requested") return ["thinking", phase === "question" ? "正在组织一个关键问题……" : "正在整理文边标注……"] as const;
    if (event.type === "terminal/preparing") return ["preparing-result", phase === "question" ? "正在组织一个关键问题……" : "正在整理文边标注……"] as const;
    return null;
  })();
  return status ? { phase, status: status[0], label: status[1] } : null;
}
