import { describe, expect, it } from "vitest";
import type { DocumentContent } from "../src/domain/document";
import {
  createProjectReadTools,
  createStoreProjectReader,
  type ContextPage,
  type ProjectContext,
  type ToolContext
} from "../src/runtime";
import { MemoryStore } from "../src/storage/MemoryStore";

function content(text: string): DocumentContent {
  return {
    schemaVersion: 1,
    value: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }]
    }
  };
}

function context(project: ProjectContext): ToolContext {
  return {
    invocationId: "invocation",
    requestId: "request",
    signal: new AbortController().signal,
    deadline: Date.now() + 10_000,
    project
  };
}

describe("trashed manuscript runtime isolation", () => {
  it("excludes trashed chapters and their annotations, then exposes them again after restore", async () => {
    const store = new MemoryStore();
    const initial = store.openProject();
    const first = store.saveDocument(initial.documents[0].id, content("two words"), initial.documents[0].revision);
    const created = store.createDocument({
      projectId: initial.project.id,
      afterDocumentId: first.id,
      expectedStructureRevision: initial.project.structureRevision
    });
    const second = store.saveDocument(created.documents[1].id, content("three hidden words"), created.documents[1].revision);
    const hiddenTag = store.saveTag(initial.project.id, {
      text: "hidden annotation",
      anchor: { documentId: second.id, revision: second.revision, from: 0, to: 5, quote: "three" }
    });

    const trashed = store.moveDocumentToTrash({
      projectId: initial.project.id,
      documentId: second.id,
      expectedStructureRevision: created.project.structureRevision
    });
    const reader = createStoreProjectReader(store);
    const tools = createProjectReadTools(reader);
    const run = async (name: string, input: unknown, project: ProjectContext) => {
      const tool = tools.find((candidate) => candidate.name === name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      return await tool.run(input, context(project)) as ContextPage;
    };
    const activeContext: ProjectContext = {
      projectId: initial.project.id,
      currentDocumentId: first.id,
      currentDocumentRevision: first.revision
    };

    expect(store.listProjects()[0].wordCount).toBe(2);
    const trashedStats = await run("get_manuscript_stats", {}, activeContext);
    expect(trashedStats.items[0]).toEqual(expect.objectContaining({ scope: "project", chapterCount: 1, wordCount: 2 }));
    expect(trashedStats.items).not.toEqual(expect.arrayContaining([expect.objectContaining({ documentId: second.id })]));
    await expect(run("read_full_manuscript", {}, activeContext)).resolves.toMatchObject({
      items: [expect.objectContaining({ documentId: first.id, text: "〔第 1 段〕two words" })]
    });
    await expect(run("search_manuscript", { query: "hidden" }, activeContext)).resolves.toMatchObject({ items: [] });
    await expect(run("read_annotations", {}, activeContext)).resolves.toMatchObject({ items: [] });

    const readChapter = tools.find((candidate) => candidate.name === "read_chapter");
    await expect(readChapter?.validate?.({ documentId: second.id }, context(activeContext))).resolves.toMatchObject({
      ok: false,
      code: "document-not-in-project"
    });

    const restored = store.restoreDocument({
      projectId: initial.project.id,
      documentId: second.id,
      expectedStructureRevision: trashed.project.structureRevision
    });
    const restoredContext: ProjectContext = {
      projectId: initial.project.id,
      currentDocumentId: second.id,
      currentDocumentRevision: second.revision
    };

    expect(store.listProjects()[0].wordCount).toBe(5);
    const restoredStats = await run("get_manuscript_stats", {}, restoredContext);
    expect(restoredStats.items[0]).toEqual(expect.objectContaining({
      scope: "project", chapterCount: 2, wordCount: 5, annotationCount: 1
    }));
    await expect(run("search_manuscript", { query: "hidden" }, restoredContext)).resolves.toMatchObject({
      items: [expect.objectContaining({ documentId: second.id })]
    });
    await expect(run("read_annotations", {}, restoredContext)).resolves.toMatchObject({
      items: [expect.objectContaining({ id: hiddenTag.id })]
    });
    expect(restored.documents.map((document) => document.id)).toContain(second.id);
  });
});
