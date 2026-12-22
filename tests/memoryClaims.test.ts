import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryService } from "../src/app/memory/MemoryService";
import { ProjectMemoryService } from "../src/app/projectMemory";
import type { DocumentContent } from "../src/domain/document";
import type { ClaimInput } from "../src/domain/memoryClaims";
import { AgentRuntime, createMemoryTools, createProjectContextContributors, createProjectReadTools,
  createStoreProjectReader, FakeProvider, MemoryExecutionJournal, toolCallEvents } from "../src/runtime";
import { memoryMaintenanceTask } from "../src/runtime/cruiseTasks";
import { MemoryEvidence } from "../src/runtime/memoryEvidence";
import type { ProviderEvent } from "../src/runtime/types";
import { MemoryStore } from "../src/storage/MemoryStore";
import { SqliteStore } from "../src/storage/SqliteStore";
import type { Store } from "../src/storage/Store";

const prose = (...parts: string[]): DocumentContent => ({
  schemaVersion: 1, value: { type: "doc", content: parts.map(text => ({ type: "paragraph", content: [{ type: "text", text }] })) }
});
const root = "玄可能已经死去。";
const motif = "水井可能暗示死亡。";
const advice = "井边的场景可能提前泄露结局。";
const independent = "车铃和过去有关。";
const memory = (path: string, id: string) => ({ kind: "memory" as const, path, id });
const paragraph = (documentId: string, n: number) => ({ kind: "paragraph" as const, documentId, paragraph: n });
const call = toolCallEvents;
const write = (path: string, content: string, claims?: ClaimInput[]) => call("write-" + path, "write_memory_file", { path, content, claims });
const read = (path: string) => call("read-" + path, "read_memory_file", { path });
const index = write("MEMORY.md", "[玄](xuan.md) [意象](motif.md) [评稿](review.md)");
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
  return { diagnostics, result };
}

async function seed(store: Store, projectId: string, documentId: string) {
  const { diagnostics } = await perform(store, projectId, [
    full, call("fold", "manage_context", { operations: [{ op: "fold", ids: ["M01"], title: "前两段", description: "对照玄和车铃的描写。" }] }),
    list, read("MEMORY.md"), index,
    write("xuan.md", root, [{ id: "fate", text: root, sources: [paragraph(documentId, 1)] }]),
    read("xuan.md"),
    write("motif.md", motif + "\n" + independent, [
      { id: "well", text: motif, sources: [memory("xuan.md", "fate")] },
      { id: "bell", text: independent, sources: [paragraph(documentId, 2)] }
    ]), read("motif.md"),
    write("review.md", advice, [{ id: "spoiler", text: advice, sources: [memory("motif.md", "well")] }]), commit
  ], true);
  expect(diagnostics.toolTrace.filter(t => t.outcome !== "ok")).toEqual([]);
}

describe("evidence for long-term Memory", () => {
  it.each(["sqlite", "in-memory"])("follows a moved paragraph and propagates edits only along relevant links (%s)", async kind => {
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
      expect(moved.result("read-xuan.md")).toMatchObject({ review: [], claims: [{ sources: [paragraph(documentId, 2)] }] });
      save("玄再也没回来。", "玄再也没回来。", "他听见车铃。");
      const ambiguous = await perform(store, projectId, [read("xuan.md")]);
      expect(ambiguous.result("read-xuan.md")).toMatchObject({ review: [{ reason: "原段落有多个匹配位置" }] });
      save("那年夏天。", "玄已经回来了。", "他听见车铃。");
      const changed = await perform(store, projectId, [list, read("xuan.md"), read("motif.md"), read("review.md")]);
      expect(changed.result("list")).toMatchObject({ files: expect.arrayContaining([
        expect.objectContaining({ path: "motif.md", needsReview: 1 }), expect.objectContaining({ path: "review.md", needsReview: 1 })
      ]) });
      expect(changed.result("read-xuan.md")).toMatchObject({ review: [{ id: "fate" }] });
      expect(changed.result("read-motif.md")).toMatchObject({ review: [{ id: "well", reason: expect.stringContaining("xuan.md#fate") }] });
      expect(changed.result("read-review.md")).toMatchObject({ review: [{ id: "spoiler" }] });
      const panel = new ProjectMemoryService(store).get(projectId);
      expect(panel.files.find(f => f.path === "motif.md")?.reviewNotes).toMatchObject([
        { id: "well", sources: ["xuan.md#fate"], reason: expect.stringContaining("需要复核") },
        { id: "bell", sources: [expect.stringContaining("第 3 段")] }
      ]);
      expect(store.getMemoryDirectory(projectId).files).toEqual(files);

      const corrected = "玄回来了。";
      const revised = await perform(store, projectId, [
        full, read("xuan.md"), write("xuan.md", corrected, [{ id: "fate", text: corrected, sources: [paragraph(documentId, 2)] }]),
        read("motif.md"), call("edit", "edit_memory_file", { path: "motif.md", edits: [{ oldText: motif, newText: "" }] }),
        read("review.md"), commit
      ]);
      expect(revised.result("read-motif.md")).toMatchObject({ review: [{ id: "well", reason: expect.stringContaining("已改写") }] });
      expect(revised.result("read-review.md")).toMatchObject({ review: [{ id: "spoiler", reason: expect.stringContaining("已移除") }] });
      expect(revised.result("commit")).toMatchObject({ status: "committed" });
      const after = await perform(store, projectId, [read("motif.md"), read("xuan.md"), read("review.md")]);
      expect(after.result("read-xuan.md")).toMatchObject({ review: [] });
      expect(after.result("read-motif.md")).toMatchObject({ review: [], claims: [{ id: "bell" }] });
      expect(after.result("read-review.md")).toMatchObject({ review: [{ id: "spoiler" }] });
      const directory = store.getMemoryDirectory(projectId);
      new ProjectMemoryService(store).clear(projectId, directory.generation, directory.files.map(({ path, revision }) => ({ path, revision })));
      expect(store.getMemoryDirectory(projectId).files.map(f => f.path)).toEqual(["MEMORY.md"]);
    } finally { store.close(); }
  });

  it("reconfirms an unchanged judgment against the new passage and clears inherited review flags", async () => {
    const store = new MemoryStore();
    const { projectId, documentId } = startProject(store);
    await seed(store, projectId, documentId);
    store.saveDocument(documentId, prose("玄这一去就是十年。", "他听见车铃。"), store.getDocument(documentId)!.revision);
    const { result } = await perform(store, projectId, [
      full, read("xuan.md"),
      call("confirm", "edit_memory_file", { path: "xuan.md", edits: [],
        claims: [{ id: "fate", text: root, sources: [paragraph(documentId, 1)] }] }), commit
    ]);
    expect(result("commit")).toMatchObject({ status: "committed", changedFiles: ["xuan.md"] });
    const data = store.getProject(projectId);
    const check = new MemoryEvidence(data).review(data.memory);
    for (const path of ["xuan.md", "motif.md", "review.md"]) expect(check(path).review).toEqual([]);
  });

  it("rejects invented or unread sources, repeated anchors and cycles without damaging earlier writes", async () => {
    const store = new MemoryStore();
    const { projectId, documentId } = startProject(store);
    const ref = (n: number) => [{ id: "fate", text: root, sources: [paragraph(documentId, n)] }];
    const { result } = await perform(store, projectId, [
      call("one", "read_manuscript_range", { documentId, startParagraph: 1, endParagraph: 1 }),
      list, read("MEMORY.md"), index, write("unread.md", root, ref(2)), write("duplicate.md", root + root, ref(1)),
      write("xuan.md", root, ref(1)), read("xuan.md"),
      write("motif.md", motif, [{ id: "well", text: motif, sources: [memory("xuan.md", "fate")] }]), read("motif.md"),
      call("cycle", "write_memory_file", { path: "xuan.md", content: root, claims: [
        { id: "fate", text: root, sources: [memory("motif.md", "well")] }
      ] }), commit
    ]);
    expect(result("write-unread.md")).toMatchObject({ error: { code: "memory-source-unread" } });
    expect(result("write-duplicate.md")).toMatchObject({ error: { code: "memory-claim-anchor" } });
    expect(result("cycle")).toMatchObject({ error: { code: "memory-claim-cycle" } });
    expect(store.getMemoryDirectory(projectId).files.find(f => f.path === "xuan.md")?.claims?.[0].sources[0].kind).toBe("paragraph");
  });

  it("detects story and annotation changes without copying the annotation text into Memory metadata", async () => {
    const store = new MemoryStore();
    const { projectId, documentId } = startProject(store);
    const note = store.saveTag(projectId, { text: "水井用来误导读者", anchor: {
      documentId, revision: store.getDocument(documentId)!.revision, quote: "玄", from: 1, to: 2
    } });
    await perform(store, projectId, [call("notes", "read_annotations", {}), list, read("MEMORY.md"), index,
      write("xuan.md", root + motif, [
        { id: "fate", text: root, sources: [{ kind: "story" }] },
        { id: "well", text: motif, sources: [{ kind: "annotation", id: note.id }] }
      ]), commit]);
    const data = store.getProject(projectId);
    expect(JSON.stringify(data.memory)).not.toContain("水井用来误导读者");
    expect(new MemoryEvidence(data).review(data.memory)("xuan.md").claims).toHaveLength(2);
    store.deleteAnnotation(projectId, note.id);
    store.updateStoryInfo({ projectId, title: "湖", description: "改写了结局", expectedRevision: data.storyInfo.revision });
    const { result } = await perform(store, projectId, [read("xuan.md")]);
    expect(result("read-xuan.md")).toMatchObject({ review: [{ id: "fate" }, { id: "well" }] });
  });
});
