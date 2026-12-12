import { expect, it, vi } from "vitest";
import { createMemoryMaintenanceCruiseTask, runMaintenance, sourceFingerprint } from "../src/app/cruise";
import { GraphService } from "../src/app/graphService";
import { MemoryService } from "../src/app/memory/MemoryService";
import { AgentRuntime, createProjectContextContributors, createStoreProjectReader, FakeProvider, toolCallEvents } from "../src/runtime";
import { createGraphTools } from "../src/runtime/graphTools";
import { SqliteStore } from "../src/storage/SqliteStore";

it.each(["no-change", "failed"] as const)("does not repeat a first read after %s until the work or switch changes", async (status) => {
  const store = new SqliteStore(":memory:");
  try {
    const project = store.createProject({ template: "single", projectTitle: "例稿" });
    const id = project.project.id;
    const graphs = new GraphService(store.story, store);
    graphs.setGraphMaintenance(id, "characters", true);
    const runtime = new AgentRuntime({
      provider: new FakeProvider(status === "failed" ? [] : [toolCallEvents("done", "finish_memory_maintenance", {})]),
      tools: createGraphTools(graphs), executionJournal: store,
      contextContributors: createProjectContextContributors(createStoreProjectReader(store))
    });
    const task = createMemoryMaintenanceCruiseTask(runtime, new MemoryService(store), graphs);
    const last = { projectId: id, taskId: task.id, taskVersion: task.version,
      lastStatus: status, lastSourceFingerprint: status === "failed" ? undefined : sourceFingerprint(project) };
    expect(task.shouldRun(project, last)).toBe(true);
    const run = task.run(project, new AbortController().signal, () => {});
    if (status === "failed") await expect(run).rejects.toThrow();
    else await expect(run).resolves.toBe("no-change");
    expect(task.shouldRun(project, last)).toBe(false);
    const changed = structuredClone(project);
    changed.documents[0].revision++;
    expect(task.shouldRun(changed, last)).toBe(true);
    graphs.setGraphMaintenance(id, "characters", false);
    graphs.setGraphMaintenance(id, "characters", true);
    expect(task.shouldRun(project, last)).toBe(true);
  } finally { store.close(); }
});

it.each(["failed", "deferred"] as const)("keeps the graph when Memory is %s without reporting cruise success", async (status) => {
  const store = new SqliteStore(":memory:");
  try {
    const project = store.createProject({ template: "single", projectTitle: "例稿" });
    const graphs = new GraphService(store.story, store);
    graphs.setGraphMaintenance(project.project.id, "plot", true);
    const memory = new MemoryService(store);
    vi.spyOn(memory, "takeCompletion").mockReturnValue({ status });
    const source = "flowchart LR\n A --> B";
    const runtime = new AgentRuntime({
      provider: new FakeProvider([
        toolCallEvents("plot", "write_graph", { kind: "plot", source }),
        toolCallEvents("save", "commit_graph_changes", {}),
        toolCallEvents("done", "finish_memory_maintenance", {})
      ]),
      tools: createGraphTools(graphs), executionJournal: store,
      contextContributors: createProjectContextContributors(createStoreProjectReader(store))
    });
    const task = createMemoryMaintenanceCruiseTask(runtime, memory, graphs);
    await expect(task.run(project, new AbortController().signal, () => {})).resolves.toBe(status);
    expect(store.story.getGraph(project.project.id, "plot")?.source).toBe(source);
  } finally { store.close(); }
});

it("builds both graphs on one cruise and preserves the old graph through a cancelled rebuild", async () => {
  const store = new SqliteStore(":memory:");
  const project = store.createProject({ template: "single", projectTitle: "例稿" });
  const id = project.project.id;
  const graphs = new GraphService(store.story, store);
  const memory = new MemoryService(store);
  const source = 'flowchart LR\n A["甲"] -->|认识| B["乙"]';
  const provider = new FakeProvider([
    toolCallEvents("people", "write_graph", { kind: "characters", source }),
    toolCallEvents("plot", "write_graph", { kind: "plot", source: "flowchart LR\n X --> Y" }),
    toolCallEvents("edit", "edit_graph", { kind: "characters", edits: [{ oldText: "认识", newText: "重逢" }] }),
    toolCallEvents("save", "commit_graph_changes", {}),
    toolCallEvents("finish", "finish_memory_maintenance", {}),
    toolCallEvents("old", "read_graph", { kind: "characters" }),
    toolCallEvents("new", "write_graph", { kind: "characters", source }),
    toolCallEvents("save2", "commit_graph_changes", {})
  ]);
  const runtime = new AgentRuntime({
    provider, tools: createGraphTools(graphs), executionJournal: store,
    contextContributors: createProjectContextContributors(createStoreProjectReader(store))
  });
  try {
    store.story.setGraphMaintenance(id, "characters", true);
    store.story.setGraphMaintenance(id, "plot", true);
    const cruise = createMemoryMaintenanceCruiseTask(runtime, memory, graphs);
    await cruise.run(project, new AbortController().signal, () => {});
    expect(store.story.getGraph(id, "characters")?.source).toContain("重逢");
    expect(store.story.getGraph(id, "plot")?.source).toContain("X --> Y");
    store.story.setGraphMaintenance(id, "characters", false);
    expect(graphs.plan(id).writable).toEqual(["plot"]);
    const controller = new AbortController();
    await expect(runMaintenance(runtime, memory, graphs, project, {
      target: "characters", mode: "rebuild", guidance: "看两人的变化"
    }, controller.signal, event => {
      if (event.type === "tool/completed" && event.callId === "save2") controller.abort();
    })).rejects.toThrow();
    expect(controller.signal.aborted).toBe(true);
    const messages = JSON.stringify(provider.requests[6].messages);
    expect(messages).toContain("看两人的变化");
    expect(messages).not.toContain("重逢");
    expect(store.story.getGraph(id, "characters")?.source).toContain("重逢");
  } finally {
    store.close();
  }
});
