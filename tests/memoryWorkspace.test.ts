import { describe, expect, it } from "vitest";
import { MemoryService } from "../src/app/memory/MemoryService";
import { MemoryWorkspace } from "../src/app/memory/MemoryWorkspace";
import { EMPTY_MEMORY_INDEX, type MemoryDirectorySnapshot } from "../src/domain/memoryFiles";
import { InMemoryMemoryFileStore } from "../src/storage/MemoryFileStore";
import { createMemoryTools } from "../src/runtime/memoryTools";
import type { ToolContext } from "../src/runtime/types";

const updatedAt = "2026-09-01T00:00:00.000Z";

function directory(files: Array<{ path: string; content: string; revision?: number }> = []): MemoryDirectorySnapshot {
  return {
    generation: 1,
    files: [
      { path: "MEMORY.md", content: EMPTY_MEMORY_INDEX, byteLength: 17, revision: 1, createdAt: updatedAt, updatedAt },
      ...files.map((file) => ({
        ...file,
        revision: file.revision ?? 1,
        byteLength: Buffer.byteLength(file.content),
        createdAt: updatedAt,
        updatedAt
      }))
    ]
  };
}

describe("MemoryWorkspace", () => {
  it("requires a read before changing an existing file", () => {
    const workspace = new MemoryWorkspace({
      invocationId: "invocation",
      projectId: "project",
      mode: "interactive",
      base: directory([{ path: "plot.md", content: "old" }])
    });

    expect(() => workspace.write("plot.md", "new")).toThrow("Read plot.md before changing it");
    expect(workspace.read("plot.md")?.content).toBe("old");
    expect(workspace.write("plot.md", "new")).toBe("replace");
    expect(workspace.read("plot.md", "base")?.content).toBe("old");
    expect(workspace.read("plot.md", "staged")?.content).toBe("new");
  });

  it("requires an index update for a file-set change", () => {
    const workspace = new MemoryWorkspace({ invocationId: "invocation", projectId: "project", mode: "interactive", base: directory() });
    workspace.list();
    workspace.write("characters.md", "# Characters\n");
    expect(() => workspace.commitInput()).toThrow("must update MEMORY.md");

    workspace.read("MEMORY.md");
    workspace.write("MEMORY.md", "# Project Memory\n\n- [Characters](characters.md)\n");
    expect(workspace.commitInput()?.changes).toEqual(expect.arrayContaining([
      { operation: "update", path: "MEMORY.md", expectedRevision: 1, content: "# Project Memory\n\n- [Characters](characters.md)\n" },
      { operation: "create", path: "characters.md", content: "# Characters\n" }
    ]));
  });

  it("applies exact edits and rejects ambiguous replacements", () => {
    const workspace = new MemoryWorkspace({
      invocationId: "invocation",
      projectId: "project",
      mode: "interactive",
      base: directory([{ path: "plot.md", content: "bell bell" }])
    });
    workspace.read("plot.md");
    expect(() => workspace.edit("plot.md", [{ oldText: "bell", newText: "lake" }])).toThrow("not unique");
    expect(workspace.edit("plot.md", [{ oldText: "bell", newText: "lake", replaceAll: true }])).toBe("lake lake");
  });

  it("rolls back staged state when a write exceeds a directory limit", () => {
    const workspace = new MemoryWorkspace({ invocationId: "invocation", projectId: "project", mode: "interactive", base: directory() });
    workspace.read("MEMORY.md");

    expect(() => workspace.write("MEMORY.md", "x".repeat(32 * 1024 + 1))).toThrow("size limit");
    expect(workspace.read("MEMORY.md", "staged")?.content).toBe(EMPTY_MEMORY_INDEX);
  });

  it("extracts bounded selection metadata from frontmatter and collapses unchanged writes", () => {
    const workspace = new MemoryWorkspace({
      invocationId: "invocation",
      projectId: "project",
      mode: "interactive",
      base: directory([{ path: "plot.md", content: "plot" }])
    });
    workspace.read("plot.md");
    workspace.write("plot.md", "plot");
    expect(workspace.commitInput()).toBeNull();

    workspace.list();
    workspace.write("style.md", "---\nname: Voice\ndescription: Narrative voice\ntype: style\n---\n\nSparse.\n");
    workspace.read("MEMORY.md");
    workspace.write("MEMORY.md", "# Project Memory\n\n- [Voice](style.md)\n");
    expect(workspace.commitInput()?.changes).toContainEqual(expect.objectContaining({
      operation: "create",
      path: "style.md",
      name: "Voice",
      description: "Narrative voice",
      type: "style"
    }));
  });

  it("keeps base, latest, and staged views separate during conflict recovery", () => {
    const workspace = new MemoryWorkspace({
      invocationId: "invocation",
      projectId: "project",
      mode: "interactive",
      base: directory([{ path: "plot.md", content: "base", revision: 4 }])
    });
    workspace.read("plot.md");
    workspace.write("plot.md", "staged");
    const result = workspace.rejectCommit(
      { status: "conflict", generation: 1, files: [{ path: "plot.md", expectedRevision: 4, currentRevision: 5, reason: "content-changed" }] },
      directory([{ path: "plot.md", content: "latest", revision: 5 }])
    );

    expect(result).toMatchObject({ status: "conflict", conflictCount: 1, retryAllowed: true });
    expect(workspace.read("plot.md", "base")?.content).toBe("base");
    expect(workspace.read("plot.md", "latest")?.content).toBe("latest");
    expect(() => workspace.read("MEMORY.md", "latest")).toThrow("limited to files reported");
    expect(workspace.read("plot.md", "staged")?.content).toBe("staged");
    expect(workspace.commitInput()?.changes).toContainEqual({ operation: "update", path: "plot.md", expectedRevision: 5, content: "staged" });
  });

  it("allows two ordinary retries, reserves the last retry for important Memory, then defers", () => {
    const workspace = new MemoryWorkspace({
      invocationId: "invocation",
      projectId: "project",
      mode: "interactive",
      base: directory([{ path: "plot.md", content: "base" }])
    });
    workspace.read("plot.md");
    workspace.write("plot.md", "staged");
    const conflict = { status: "conflict" as const, generation: 1, files: [{ path: "plot.md", expectedRevision: 1, currentRevision: 2, reason: "content-changed" as const }] };
    const latest = directory([{ path: "plot.md", content: "latest", revision: 2 }]);

    expect(workspace.rejectCommit(conflict, latest)).toMatchObject({ conflictCount: 1, retryAllowed: true });
    expect(workspace.rejectCommit(conflict, latest)).toMatchObject({ conflictCount: 2, retryAllowed: true });
    expect(workspace.rejectCommit(conflict, latest)).toMatchObject({ conflictCount: 3, retryAllowed: "important-only" });
    expect(workspace.rejectCommit(conflict, latest)).toMatchObject({ status: "deferred", conflictCount: 4, retryAllowed: false });
    expect(() => workspace.write("plot.md", "again")).toThrow("disabled");
    expect(workspace.read("plot.md", "staged")?.content).toBe("staged");
  });

  it("can resolve a delete conflict when the latest file is already absent", () => {
    const workspace = new MemoryWorkspace({
      invocationId: "invocation",
      projectId: "project",
      mode: "interactive",
      base: directory([{ path: "plot.md", content: "base" }])
    });
    workspace.read("plot.md");
    workspace.delete("plot.md");
    workspace.rejectCommit(
      { status: "conflict", generation: 2, files: [{ path: "plot.md", expectedRevision: 1, reason: "file-deleted" }] },
      { generation: 2, files: directory().files }
    );

    expect(workspace.read("plot.md", "latest")).toBeNull();
    expect(workspace.commitInput()).toBeNull();
  });
});

describe("MemoryService", () => {
  it("commits unrelated existing files without a directory-generation conflict", () => {
    const store = new InMemoryMemoryFileStore();
    store.initializeProject("project");
    const setup = store.getMemoryDirectory("project");
    store.commitMemoryChanges({
      projectId: "project", mode: "migration", expectedGeneration: setup.generation,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: 1, content: "# Project Memory\n\n- plot\n- style\n" },
        { operation: "create", path: "plot.md", content: "plot" },
        { operation: "create", path: "style.md", content: "style" }
      ]
    });
    const service = new MemoryService(store);
    service.open({ invocationId: "one", projectId: "project", mode: "interactive" });
    service.open({ invocationId: "two", projectId: "project", mode: "cruising" });
    service.read("one", "project", "plot.md");
    service.read("two", "project", "style.md");
    service.write("one", "project", "plot.md", "plot one");
    service.write("two", "project", "style.md", "style two");

    expect(service.commit("one", "project")).toMatchObject({ status: "committed" });
    expect(service.commit("two", "project")).toMatchObject({ status: "committed" });
    expect(store.getMemoryDirectory("project").files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "plot.md", content: "plot one", revision: 2 }),
      expect.objectContaining({ path: "style.md", content: "style two", revision: 2 })
    ]));
  });

  it("returns a conflict without partially committing a multi-file write set", () => {
    const store = new InMemoryMemoryFileStore();
    store.initializeProject("project");
    let snapshot = store.getMemoryDirectory("project");
    store.commitMemoryChanges({
      projectId: "project", mode: "migration", expectedGeneration: snapshot.generation,
      changes: [
        { operation: "update", path: "MEMORY.md", expectedRevision: 1, content: "# Project Memory\n\n- plot\n- style\n" },
        { operation: "create", path: "plot.md", content: "plot" },
        { operation: "create", path: "style.md", content: "style" }
      ]
    });
    const service = new MemoryService(store);
    service.open({ invocationId: "agent", projectId: "project", mode: "interactive" });
    service.read("agent", "project", "plot.md");
    service.read("agent", "project", "style.md");
    service.write("agent", "project", "plot.md", "agent plot");
    service.write("agent", "project", "style.md", "agent style");

    snapshot = store.getMemoryDirectory("project");
    const plot = snapshot.files.find((file) => file.path === "plot.md")!;
    store.commitMemoryChanges({
      projectId: "project", mode: "cruising", expectedGeneration: snapshot.generation,
      changes: [{ operation: "update", path: "plot.md", expectedRevision: plot.revision, content: "other plot" }]
    });

    expect(service.commit("agent", "project")).toMatchObject({ status: "conflict", conflictCount: 1 });
    expect(store.getMemoryDirectory("project").files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "plot.md", content: "other plot" }),
      expect.objectContaining({ path: "style.md", content: "style" })
    ]));
  });

  it("turns persistence failure into an isolated terminal Memory failure", () => {
    const base = directory([{ path: "plot.md", content: "plot" }]);
    const service = new MemoryService({
      getMemoryDirectory: () => base,
      commitMemoryChanges: () => { throw new Error("disk full"); }
    });
    service.open({ invocationId: "agent", projectId: "project", mode: "interactive" });
    service.read("agent", "project", "plot.md");
    service.write("agent", "project", "plot.md", "new plot");

    expect(service.commit("agent", "project")).toEqual({
      status: "failed",
      code: "memory-persistence-failed",
      retryAllowed: false,
      committed: false,
      message: expect.stringContaining("primary task result")
    });
    expect(() => service.write("agent", "project", "plot.md", "retry")).toThrow("disabled");
  });
});

describe("Memory tools", () => {
  it("exposes bounded metadata, content authority, and staged writes through ToolDefinition", async () => {
    const store = new InMemoryMemoryFileStore();
    store.initializeProject("project");
    const service = new MemoryService(store);
    service.open({ invocationId: "invocation", projectId: "project", mode: "interactive" });
    const tools = new Map(createMemoryTools(service).map((tool) => [tool.name, tool]));
    const context: ToolContext = {
      invocationId: "invocation",
      requestId: "request",
      signal: new AbortController().signal,
      deadline: Date.now() + 1_000,
      project: { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 }
    };

    const listed = await tools.get("list_memory_files")!.run({}, context) as Record<string, unknown>;
    expect(listed).toMatchObject({
      status: "ok",
      memoryState: "empty",
      message: expect.stringContaining("Project Memory is empty"),
      files: [expect.objectContaining({ path: "MEMORY.md", revision: 1 })]
    });
    expect(JSON.stringify(listed)).not.toContain(EMPTY_MEMORY_INDEX);

    const read = await tools.get("read_memory_file")!.run({ path: "MEMORY.md" }, context);
    expect(read).toMatchObject({
      status: "empty",
      memoryState: "empty",
      message: expect.stringContaining("not merely unread"),
      authority: "project-memory"
    });
    expect((read as { content?: string }).content).toBe(EMPTY_MEMORY_INDEX);
    await tools.get("write_memory_file")!.run({ path: "MEMORY.md", content: "# Project Memory\n\nShort index.\n" }, context);
    const staged = await tools.get("read_memory_file")!.run({ path: "MEMORY.md", view: "staged" }, context);
    expect(staged).toMatchObject({
      status: "found",
      memoryState: "available",
      content: "# Project Memory\n\nShort index.\n",
      authority: "ai-inference"
    });
    await expect(tools.get("commit_memory_changes")!.run({}, context)).resolves.toMatchObject({ status: "committed" });
  });

  it("lists a staged new file without inventing a committed revision", async () => {
    const store = new InMemoryMemoryFileStore();
    store.initializeProject("project");
    const service = new MemoryService(store);
    service.open({ invocationId: "invocation", projectId: "project", mode: "interactive" });
    const tools = new Map(createMemoryTools(service).map((tool) => [tool.name, tool]));
    const context: ToolContext = {
      invocationId: "invocation",
      requestId: "request",
      signal: new AbortController().signal,
      deadline: Date.now() + 1_000,
      project: { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 }
    };

    await tools.get("list_memory_files")!.run({}, context);
    await tools.get("write_memory_file")!.run({ path: "plot.md", content: "# Plot\n" }, context);
    const listed = await tools.get("list_memory_files")!.run({}, context) as {
      files: Array<{ path: string; bytes: number; revision?: number; updatedAt: string }>;
      sourceVersions: Array<{ id: string; revision: number }>;
    };

    expect(listed.files.find((file) => file.path === "plot.md")).toMatchObject({
      path: "plot.md",
      bytes: 7,
      updatedAt: "1970-01-01T00:00:00.000Z"
    });
    expect(listed.files.find((file) => file.path === "plot.md")?.revision).toBeUndefined();
    expect(listed.sourceVersions.some((version) => version.id.endsWith(":plot.md"))).toBe(false);
  });
});
