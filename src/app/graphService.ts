import { DomainError } from "../shared/domainError";
import type { GraphKind, MaintenanceInput, StoryGraph } from "../shared/story";
import type { StoryStore } from "../storage/StoryStore";
import type { Store } from "../storage/Store";
import type { ToolContext } from "../runtime/types";

export type GraphPlan = {
  mode: "cruise" | "check" | "rebuild";
  writable: GraphKind[];
  missing: GraphKind[];
};

type Workspace = {
  projectId: string;
  plan: GraphPlan;
  staged: Map<GraphKind, StoryGraph>;
  committed: StoryGraph[];
};

export class GraphService {
  private readonly workspaces = new Map<string, Workspace>();

  constructor(
    private readonly store: StoryStore,
    private readonly checkpoints: Pick<Store, "getCruiseTaskState" | "saveCruiseTaskState">
  ) {}

  setGraphMaintenance(projectId: string, kind: GraphKind, enabled: boolean): void {
    if (this.store.getGraphSettings(projectId)[kind] === enabled) return;
    this.store.setGraphMaintenance(projectId, kind, enabled);
    this.recordAttempt(projectId, kind);
  }

  cruisePlan(projectId: string, fingerprint: string) {
    const plan = this.plan(projectId);
    const skipped = plan.missing.filter(kind => {
      const taskId = `cruise-first-${kind}`;
      return this.checkpoints.getCruiseTaskState(projectId, taskId)?.lastSourceFingerprint === fingerprint;
    });
    // A Memory retry must not ask the model to start the same missing graph again.
    plan.missing = plan.missing.filter(kind => !skipped.includes(kind));
    plan.writable = plan.writable.filter(kind => !skipped.includes(kind));
    return { ...plan, skipped: skipped.length > 0 };
  }

  recordAttempt(projectId: string, kind: GraphKind, fingerprint?: string): void {
    const taskId = `cruise-first-${kind}`;
    this.checkpoints.saveCruiseTaskState({
      projectId, taskId, taskVersion: 1,
      lastStatus: fingerprint ? "no-change" : "idle", lastSourceFingerprint: fingerprint
    });
  }

  plan(projectId: string, input?: MaintenanceInput): GraphPlan {
    const settings = input ? undefined : this.store.getGraphSettings(projectId);
    const writable: GraphKind[] = input
      ? input.target === "memory" ? [] : [input.target]
      : (["characters", "plot"] as const).filter(kind => settings?.[kind]);
    const missing = input?.mode === "rebuild" ? [] : writable.filter(kind => !this.store.getGraph(projectId, kind));
    return { mode: input?.mode ?? "cruise", writable, missing };
  }

  open(invocationId: string, projectId: string, plan: GraphPlan): Workspace {
    const workspace = { projectId, plan, staged: new Map<GraphKind, StoryGraph>(), committed: [] };
    this.workspaces.set(invocationId, workspace);
    return workspace;
  }

  close(invocationId: string): void {
    this.workspaces.delete(invocationId);
  }

  read(context: ToolContext, kind: GraphKind): StoryGraph | null {
    const workspace = this.workspaces.get(context.invocationId);
    if (workspace?.projectId === context.project.projectId) {
      const draft = workspace.staged.get(kind) ?? workspace.committed.find(graph => graph.kind === kind);
      if (draft) return draft;
      if (workspace.plan.mode === "rebuild" && workspace.plan.writable.includes(kind)) return null;
    }
    return this.store.getGraph(context.project.projectId, kind);
  }

  async stage(context: ToolContext, graph: StoryGraph) {
    const workspace = this.workspace(context);
    if (!workspace.plan.writable.includes(graph.kind)) throw new DomainError("graph-readonly", "本次不能修改这张图。");
    await parseGraph(graph.source);
    context.signal.throwIfAborted();
    workspace.staged.set(graph.kind, graph);
    return { status: "staged" };
  }

  commit(context: ToolContext) {
    const workspace = this.workspace(context);
    let graphs = [...workspace.staged.values()];
    if (workspace.plan.mode === "cruise") {
      const settings = this.store.getGraphSettings(workspace.projectId);
      graphs = graphs.filter(graph => settings[graph.kind]);
    }
    if (!graphs.length) {
      workspace.staged.clear();
      return { status: "no-changes" };
    }
    // A rebuild is published only after the whole invocation succeeds.
    if (workspace.plan.mode !== "rebuild") this.store.saveGraphs(workspace.projectId, graphs);
    workspace.committed = graphs;
    workspace.staged.clear();
    return { status: "committed" };
  }

  finish(workspace: Workspace): void {
    if (workspace.staged.size) throw new Error("图的修改未提交。");
    const { mode, missing } = workspace.plan;
    if ((mode === "rebuild" || (mode === "check" && missing.length)) && !workspace.committed.length) {
      throw new Error("没有生成新图。");
    }
    if (mode === "rebuild") {
      this.store.saveGraphs(workspace.projectId, workspace.committed);
    }
  }

  private workspace(context: ToolContext): Workspace {
    const workspace = this.workspaces.get(context.invocationId);
    if (!workspace || workspace.projectId !== context.project.projectId) {
      throw new DomainError("graph-readonly", "本次不能改图。", false);
    }
    return workspace;
  }
}

async function parseGraph(source: string): Promise<void> {
  if (!/^\s*(flowchart|graph)\b/.test(source)) throw new DomainError("graph-type", "请用 Mermaid flowchart。");
  // Mermaid sanitizes labels even during parse. Give DOMPurify a private DOM in Electron's main process.
  const { default: purify } = await import("dompurify");
  if (!purify.isSupported) {
    const { JSDOM } = await import("jsdom");
    Object.assign(purify, purify(new JSDOM("").window));
  }
  const { default: mermaid } = await import("mermaid");
  try {
    await mermaid.parse(source);
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n", 3).join("\n") : "";
    throw new DomainError("graph-syntax", `图语法有误。\n${detail}`);
  }
}
