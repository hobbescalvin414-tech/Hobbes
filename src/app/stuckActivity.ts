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
  minimumVisibleMs: 1_000,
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
    this.queueShow(activity);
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

  private queueShow(activity: StuckActivity): void {
    if (!this.visible) {
      this.show(activity);
      return;
    }
    if (this.visible.status === activity.status && this.visible.label === activity.label) return;
    if (this.updateTimer) clearTimeout(this.updateTimer);
    if (isSpecificActivity(activity)) {
      this.updateTimer = null;
      this.show(activity);
      return;
    }
    const remaining = Math.max(0, this.timing.minimumVisibleMs - (this.now() - this.visibleAt));
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null;
      if (!this.finished) this.show(this.pending ?? activity);
    }, Math.max(this.timing.debounceMs, remaining));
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
      const quiet: StuckActivity = { phase: this.phase, status: "still-working", label: "Hobbes 还在琢磨……" };
      this.pending = quiet;
      if (this.visible) this.queueShow(quiet);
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
      if (event.activityKey === "author-annotations.read") return ["reading-annotations", "Hobbes 在查看你的标签"] as const;
      if (event.activityKey === "manuscript.focus" || event.activityKey === "manuscript.nearby") {
        return [event.activityKey === "manuscript.focus" ? "reading-selection" : "reading-chapter", "Hobbes 正在阅读"] as const;
      }
      if (event.activityKey === "project-memory.read") return ["reading-memory", "正在回忆往事……"] as const;
      return ["preparing", "Hobbes 正在思索"] as const;
    }
    if (event.type === "tool/requested") {
      if (event.toolName === "read_graph") return ["reading-memory", "Hobbes 在看故事图"] as const;
      if (event.toolName === "read_reader_notes") return ["reading-memory", "Hobbes 在读模拟读者笔记"] as const;
      if (event.toolName === "list_memory_files" || event.toolName === "read_memory_file") {
        return ["reading-memory", "正在回忆往事……"] as const;
      }
      if (event.toolName === "write_memory_file" || event.toolName === "edit_memory_file" || event.toolName === "delete_memory_file") {
        return ["maintaining-memory", "你的文字让 Hobbes 印象深刻……"] as const;
      }
      if (event.activityKey === "manuscript.search") return ["searching-manuscript", "Hobbes 正在阅读"] as const;
      if (event.activityKey === "manuscript.read" || event.activityKey === "manuscript.stats") {
        return ["reading-manuscript", "Hobbes 正在阅读"] as const;
      }
      if (event.activityKey === "author-annotations.read") return ["reading-annotations", "Hobbes 在查看你的标签"] as const;
      if (event.activityKey === "story-info.read") return ["reading-manuscript", "Hobbes 正在梳理故事信息"] as const;
      if (event.activityKey === "project-memory.read") return ["reading-memory", "正在回忆往事……"] as const;
      if (event.activityKey === "project-memory.stage") return ["maintaining-memory", "Hobbes 正在整理记忆……"] as const;
    }
    if (event.type === "context/reducing" || event.type === "context/compacting") return ["organizing-context", "Hobbes 正在冥思苦想"] as const;
    if (event.type === "provider/requested") return ["thinking", "Hobbes 正在思考"] as const;
    if (event.type === "provider/progress") {
      if (event.phase === "waiting") return ["thinking", "Hobbes 正在思考"] as const;
      if (event.phase === "reasoning") return ["thinking", "Hobbes 正在冥思苦想"] as const;
      if (event.phase === "responding" || event.phase === "completed") {
        return ["preparing-result", "Hobbes 正在整理思路"] as const;
      }
    }
    if (event.type === "terminal/preparing") return ["preparing-result", "Hobbes 正在整理思路"] as const;
    return null;
  })();
  return status ? { phase, status: status[0], label: status[1] } : null;
}

function isSpecificActivity(activity: StuckActivity): boolean {
  return !["preparing", "organizing-context", "thinking", "preparing-result", "still-working"].includes(activity.status);
}
