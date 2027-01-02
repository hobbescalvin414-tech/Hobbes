import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryService } from "../src/app/memory/MemoryService";
import { SemanticReview } from "../src/app/semanticReview";
import { Library } from "../src/app/library";
import { cruiseBaseline } from "../src/app/cruiseDiff";
import { ProjectMemoryService } from "../src/app/projectMemory";
import type { DocumentContent } from "../src/domain/document";
import type { ClaimInput } from "../src/domain/memoryClaims";
import { AgentRuntime, createMemoryTools, createProjectContextContributors, createProjectReadTools,
  createStoreProjectReader, FakeProvider, MemoryExecutionJournal, toolCallEvents } from "../src/runtime";
import { memoryMaintenanceTask } from "../src/runtime/cruiseTasks";
import type { ProviderEvent } from "../src/runtime/types";
import { MemoryStore } from "../src/storage/MemoryStore";
import { SqliteStore } from "../src/storage/SqliteStore";
import type { Store } from "../src/storage/Store";

const prose = (...parts: string[]): DocumentContent => ({
  schemaVersion: 1, value: { type: "doc", content: parts.map(text => ({ type: "paragraph", content: [{ type: "text", text }] })) }
});
const root = "玄可能已经死去。";
const motif = "水井可能暗示死亡。";
const independent = "车铃和过去有关。";
const paragraph = (documentId: string, n: number) => ({ kind: "paragraph" as const, documentId, paragraph: n });
const call = toolCallEvents;
const write = (path: string, content: string, claims?: ClaimInput[]) => call("write-" + path, "write_memory_file", { path, content, claims });
const read = (path: string) => call("read-" + path, "read_memory_file", { path });
const index = write("MEMORY.md", "[玄](xuan.md)");
const list = call("list", "list_memory_files", {});
const commit = call("commit", "commit_memory_changes", {});
const full = call("book", "read_full_manuscript", {});
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function startProject(store: Store) {
  const data = store.createProject({ template: "single", projectTitle: "湖" });
  const first = data.documents[0];
  store.saveDocument(first.id, prose("玄再也没回来。", "他听见车铃。"), first.revision);
  return { projectId: data.project.id, documentId: first.id };
}

async function perform(store: Store, projectId: string, steps: ProviderEvent[][], folding = false) {
  const snapshot = store.getProject(projectId);
  const document = snapshot.documents[0];
  const reader = createStoreProjectReader(store);
  const service = new MemoryService(store);
  const provider = new FakeProvider([...steps, call("done", "finish_memory_maintenance", {})]);
  const runtime = new AgentRuntime({
    contextMode: folding ? "folding" : "classic", provider,
    tools: [...createProjectReadTools(reader), ...createMemoryTools(service)],
    contextContributors: createProjectContextContributors(reader), executionJournal: new MemoryExecutionJournal()
  });
  const handle = runtime.start(memoryMaintenanceTask, {}, {
    projectId, snapshot, currentDocumentId: document.id, currentDocumentRevision: document.revision
  });
  service.open({ invocationId: handle.invocationId, projectId, mode: "cruising", base: snapshot.memory });
  const { diagnostics } = await handle.result.finally(() => service.close(handle.invocationId));
  const result = (id: string) => {
    const message = provider.requests.at(-1)!.messages.find(m => m.role === "tool" && m.callId === id);
    return message?.role === "tool" && message.content.find(b => b.type === "json")?.value;
  };
  return { diagnostics, result, initial: provider.requests[0].messages };
}

async function seed(store: Store, projectId: string, documentId: string) {
  const { diagnostics } = await perform(store, projectId, [
    full, call("fold", "manage_context", { operations: [{ op: "fold", ids: ["M01"], title: "前两段", description: "对照玄和车铃的描写。", summary: "记录玄与车铃。" }] }),
    list, read("MEMORY.md"), index,
    write("xuan.md", root + "\n" + independent, [
      { text: root, sources: [paragraph(documentId, 1)] },
      { text: independent, sources: [paragraph(documentId, 2)] }
    ]), commit
  ], true);
  expect(diagnostics.toolTrace.filter(t => t.outcome !== "ok")).toEqual([]);
}

describe("evidence for long-term Memory", () => {
  it("reviews later revelations only after delivered memory and current passages, without repeating a finished batch", async()=>{
    const store = new SqliteStore(":memory:");
    try {
      const {projectId,documentId}=startProject(store);
      await seed(store,projectId,documentId);
      const before=store.getProject(projectId);
      store.saveDocument(documentId,prose("玄再也没回来。","他听见车铃。","玄在另一座城里活得好好的。"),before.documents[0].revision);
      const data=store.getProject(projectId);
      const library=new Library(store.db,{model:"test",embed:async texts=>texts.map(()=>[1,0])});
      const memory=new MemoryService(store);
      const provider=new FakeProvider([commit,read("xuan.md"),
        call("range","read_manuscript_range",{documentId,startParagraph:1,endParagraph:3}),
        call("edit","edit_memory_file",{path:"xuan.md",edits:[{oldText:root,newText:"玄还活着。"}],
          claims:[{text:"玄还活着。",sources:[paragraph(documentId,3)]}]}),
        call("save","commit_memory_changes",{}),
        call("finish","finish_memory_maintenance",{})]);
      const runtime=new AgentRuntime({provider,tools:[...createProjectReadTools(createStoreProjectReader(store)),...createMemoryTools(memory)],
        executionJournal:new MemoryExecutionJournal()});
      const review=new SemanticReview(store.db,library,runtime,memory);
      const signal=new AbortController().signal;
      review.capture(data,cruiseBaseline(before));
      expect(await review.run(data,signal)).toBe(false);
      library.setSemantic(projectId,true,"test");
      review.capture(data,cruiseBaseline(before));
      expect(await review.run(data,signal)).toBe(true);
      expect(JSON.stringify(provider.requests[0])).not.toContain("活得好好的");
      expect(provider.requests[1].messages.some(m=>m.role==="tool" && m.status==="rejected")).toBe(true);
      expect(await review.run(data,signal)).toBe(false);
      expect(store.getProject(projectId).memory.files.find(f=>f.path==="xuan.md")?.content).toBe("玄还活着。\n"+independent);
    } finally {store.close();}
  });
  it.each(["sqlite", "in-memory"])("follows a moved paragraph, flags only changed evidence and accepts a normal edit (%s)", async kind => {
    const dir = mkdtempSync(join(tmpdir(), "hobbes-claims-"));
    directories.push(dir);
    const path = join(dir, "project.sqlite");
    let store: Store = kind === "sqlite" ? new SqliteStore(path) : new MemoryStore();
    try {
      const { projectId, documentId } = startProject(store);
      await seed(store, projectId, documentId);
      if (kind === "sqlite") {
        store.close();
        store = new SqliteStore(path);
      }
      const files = store.getMemoryDirectory(projectId).files;
      expect(files.find(f => f.path === "xuan.md")?.claims?.[0].sources[0]).toMatchObject({ kind: "paragraph", documentId, paragraph: 1 });
      expect(JSON.stringify(files)).not.toContain("玄再也没回来");
      const save = (...parts: string[]) => store.saveDocument(documentId, prose(...parts), store.getDocument(documentId)!.revision);
      save("那年夏天。", "玄再也没回来。", "他听见车铃。");
      const moved = await perform(store, projectId, [read("xuan.md")]);
      expect(moved.result("read-xuan.md")).toMatchObject({ claims: [
        { text: root, sources: [paragraph(documentId, 2)] },
        { text: independent, sources: [paragraph(documentId, 3)] }
      ] });
      save("玄再也没回来。", "玄再也没回来。", "他听见车铃。");
      const ambiguous = await perform(store, projectId, [read("xuan.md")]);
      expect(ambiguous.result("read-xuan.md")).toMatchObject({ claims: [{ reason: "原段落有多个匹配位置" }, {}] });

      save("那年夏天。", "玄已经回来了。", "他听见车铃。");
      const changed = await perform(store, projectId, [list, read("xuan.md")]);
      expect(JSON.stringify(changed.initial)).not.toContain("memory-review");
      expect(changed.result("list")).toMatchObject({ files: expect.arrayContaining([
        expect.objectContaining({ path: "xuan.md", needsReview: 1 })
      ]) });
      expect(changed.result("list")).not.toHaveProperty("reviewQueue");
      expect(changed.result("read-xuan.md")).toMatchObject({ claims: [
        { text: root, reason: expect.stringContaining("改写或删除") }, { text: independent }
      ] });
      const panel = new ProjectMemoryService(store).get(projectId);
      expect(panel.files.find(f => f.path === "xuan.md")?.reviewNotes).toMatchObject([
        { text: root, reason: expect.stringContaining("改写或删除") },
        { text: independent, sources: [expect.stringContaining("第 3 段")] }
      ]);
      expect(store.getMemoryDirectory(projectId).files).toEqual(files);
      const corrected = "玄回来了。";
      const revised = await perform(store, projectId, [
        read("xuan.md"), call("range", "read_manuscript_range", { documentId, startParagraph: 2, endParagraph: 2 }),
        call("edit", "edit_memory_file", { path: "xuan.md", edits: [{ oldText: root, newText: corrected }],
          claims: [{ text: corrected, sources: [paragraph(documentId, 2)] }] }),
        call("staged", "read_memory_file", { path: "xuan.md" }), commit
      ]);
      expect(revised.result("commit")).toMatchObject({ status: "committed" });
      const expected = expect.arrayContaining([
        { text: corrected, sources: [paragraph(documentId, 2)] },
        { text: independent, sources: [paragraph(documentId, 3)] }
      ]);
      expect(revised.result("staged")).toMatchObject({ claims: expected });
      expect((await perform(store, projectId, [read("xuan.md")])).result("read-xuan.md")).toMatchObject({ claims: expected });
    } finally {
      store.close();
    }
  });

  it("refreshes an unchanged sentence without retyping the note, and drops removed evidence", async () => {
    const store = new MemoryStore();
    const { projectId, documentId } = startProject(store);
    await seed(store, projectId, documentId);
    store.saveDocument(documentId, prose("玄这一去就是十年。", "他听见车铃。"), store.getDocument(documentId)!.revision);
    const { result } = await perform(store, projectId, [
      full, read("xuan.md"), call("refresh", "edit_memory_file", { path: "xuan.md",
        claims: [{ text: root, sources: [paragraph(documentId, 1)] }] }), commit
    ]);
    expect(result("commit")).toMatchObject({ status: "committed", changedFiles: ["xuan.md"] });
    const after = await perform(store, projectId, [read("xuan.md"),
      call("remove", "edit_memory_file", { path: "xuan.md", edits: [{ oldText: root, newText: "" }] }), commit]);
    expect(after.result("read-xuan.md")).toMatchObject({ claims: [
      { text: root, sources: [paragraph(documentId, 1)] }, { text: independent }
    ] });
    expect(JSON.stringify(after.result("read-xuan.md"))).not.toContain('"reason"');
    expect(store.getMemoryDirectory(projectId).files.find(f => f.path === "xuan.md")?.claims).toMatchObject([{ text: independent }]);
  });

  it("rejects unread sources and ambiguous anchors without blocking free notes", async () => {
    const store = new MemoryStore();
    const { projectId, documentId } = startProject(store);
    const ref = (n: number) => [{ text: root, sources: [paragraph(documentId, n)] }];
    const { result } = await perform(store, projectId, [
      call("one", "read_manuscript_range", { documentId, startParagraph: 1, endParagraph: 1 }),
      list, read("MEMORY.md"), index, write("unread.md", root, ref(2)), write("duplicate.md", root + root, ref(1)),
      write("xuan.md", root), commit
    ]);
    expect(result("write-unread.md")).toMatchObject({ error: { code: "memory-source-unread" } });
    expect(result("write-duplicate.md")).toMatchObject({ error: { code: "memory-claim-anchor" } });
    const topic = store.getMemoryDirectory(projectId).files.find(f => f.path === "xuan.md");
    expect(topic?.content).toBe(root);
    expect(topic?.claims).toBeUndefined();
  });

  it("reads V17 notes without exposing old readings as evidence and retains them on refresh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hobbes-legacy-"));
    directories.push(dir);
    const store = new SqliteStore(join(dir, "legacy.sqlite"));
    try {
      const { projectId } = startProject(store);
      const history = [{ text: motif, reason: "早期推测", savedAt: new Date().toISOString() }];
      store.commitMemoryChanges({ projectId, mode: "migration", expectedGeneration: store.getMemoryDirectory(projectId).generation,
        changes: [{ operation: "update", path: "MEMORY.md", content: "[玄](xuan.md)", expectedRevision: 1 },
          { operation: "create", path: "xuan.md", content: root, claims: [
          { id: "fate", text: root, history, sources: [
            { kind: "ending", stamp: "a".repeat(64) }, { kind: "memory", path: "other.md", id: "other", stamp: "b".repeat(64) }
          ] }
        ] }] });
      const { result } = await perform(store, projectId, [read("xuan.md"),
        call("refresh", "edit_memory_file", { path: "xuan.md", claims: [{ text: root, sources: [{ kind: "story" }] }] }), commit]);
      expect(result("read-xuan.md")).toMatchObject({ claims: [{ text: root, sources: [], reason: expect.stringContaining("旧版") }] });
      expect(JSON.stringify(result("read-xuan.md"))).not.toContain(motif);
      expect(store.getMemoryDirectory(projectId).files.find(f => f.path === "xuan.md")?.claims)
        .toMatchObject([{ history, sources: [{ kind: "story" }] }]);
    } finally {
      store.close();
    }
  });

  it("detects story and annotation changes without copying the annotation text into Memory metadata", async () => {
    const store = new MemoryStore();
    const { projectId, documentId } = startProject(store);
    const note = store.saveTag(projectId, { text: "水井用来误导读者", anchor: {
      documentId, revision: store.getDocument(documentId)!.revision, quote: "玄", from: 1, to: 2
    } });
    await perform(store, projectId, [call("notes", "read_annotations", {}), list, read("MEMORY.md"), index,
      write("xuan.md", root + motif, [
        { text: root, sources: [{ kind: "story" }] },
        { text: motif, sources: [{ kind: "annotation", id: note.id }] }
      ]), commit]);
    const data = store.getProject(projectId);
    expect(JSON.stringify(data.memory)).not.toContain("水井用来误导读者");
    store.deleteAnnotation(projectId, note.id);
    store.updateStoryInfo({ projectId, title: "湖", description: "改写了结局", expectedRevision: data.storyInfo.revision });
    const { result } = await perform(store, projectId, [read("xuan.md")]);
    expect(result("read-xuan.md")).toMatchObject({ claims: [
      { text: root, reason: "故事信息已更新" }, { text: motif, reason: "批注已修改或删除" }
    ] });
  });
});
