import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DocumentService } from "../src/app/documentService";
import { StoryInfoService } from "../src/app/storyInfoService";
import { getDocumentText } from "../src/domain/document";
import { SqliteStore } from "../src/storage/SqliteStore";
import { MemoryStore } from "../src/storage/MemoryStore";

const paths: string[] = [];

afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("project structure and StoryInfo", () => {
  it("inserts an empty chapter after the active chapter and preserves document revisions", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-structure-"));
    paths.push(folder);
    const store = new SqliteStore(join(folder, "project.sqlite"));
    const project = store.createProject({ template: "chapters", projectTitle: "P" });
    const documents = new DocumentService(store);
    const original = project.documents[0];

    const first = documents.create(project.project.id, original.id, project.project.structureRevision);
    const second = documents.create(project.project.id, original.id, first.project.structureRevision);

    expect(second.documents.map((document) => document.order)).toEqual([0, 1, 2]);
    expect(second.documents[0]).toMatchObject({ id: original.id, revision: original.revision });
    expect(second.documents[1].title).toBe("");
    expect(getDocumentText(second.documents[1].content)).toBe("");
    expect(second.project.structureRevision).toBe(3);
    store.close();
  });

  it("renames without changing manuscript revision or anchors and rejects stale structure writes", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-rename-"));
    paths.push(folder);
    const store = new SqliteStore(join(folder, "project.sqlite"));
    const project = store.createProject({ template: "chapters", projectTitle: "P" });
    const document = project.documents[0];
    const annotation = store.saveTag(project.project.id, {
      text: "note",
      anchor: { documentId: document.id, revision: document.revision, from: 0, to: 0, quote: "" }
    });

    const renamed = store.renameDocument({
      projectId: project.project.id,
      documentId: document.id,
      title: "",
      expectedStructureRevision: project.project.structureRevision
    });
    expect(renamed.project.structureRevision).toBe(project.project.structureRevision);

    const changed = store.renameDocument({
      projectId: project.project.id,
      documentId: document.id,
      title: "新章名",
      expectedStructureRevision: renamed.project.structureRevision
    });
    expect(changed.documents[0]).toMatchObject({ title: "新章名", revision: document.revision });
    expect(store.listAnnotations(document.id)[0].anchor).toEqual(annotation.anchor);
    expect(() => store.renameDocument({
      projectId: project.project.id,
      documentId: document.id,
      title: "stale",
      expectedStructureRevision: renamed.project.structureRevision
    })).toThrow("structure revision conflict");
    expect(store.getDocument(document.id)?.title).toBe("新章名");
    store.close();
  });

  it("rejects chapter creation in single mode", () => {
    const store = new SqliteStore(":memory:");
    const project = store.createProject({ template: "single", projectTitle: "P" });
    expect(() => store.createDocument({
      projectId: project.project.id,
      afterDocumentId: project.documents[0].id,
      expectedStructureRevision: project.project.structureRevision
    })).toThrow("cannot create chapters");
    expect(store.getProject(project.project.id).documents).toHaveLength(1);
    store.close();
  });

  it("saves and clears StoryInfo with an independent revision CAS", () => {
    const store = new SqliteStore(":memory:");
    const project = store.createProject({ template: "chapters", projectTitle: "Local" });
    const service = new StoryInfoService(store);
    const saved = service.update(project.project.id, "小说名", "整体说明", project.storyInfo.revision);

    expect(saved).toMatchObject({ title: "小说名", description: "整体说明", revision: 2 });
    expect(store.getProject(project.project.id).project.structureRevision).toBe(1);
    expect(() => service.update(project.project.id, "stale", "", 1)).toThrow("Story info revision conflict");
    const cleared = service.update(project.project.id, "", "", saved.revision);
    expect(cleared).toMatchObject({ title: "", description: "", revision: 3 });
    store.close();
  });

  it("persists a recovery snapshot before returning a divergent save conflict", () => {
    const store = new MemoryStore();
    const service = new DocumentService(store);
    const original = store.openProject().documents[0];
    const remote = { schemaVersion: 1 as const, value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "remote" }] }] } };
    const local = { schemaVersion: 1 as const, value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "local" }] }] } };
    store.saveDocument(original.id, remote, original.revision);

    const result = service.save(original.id, local, original.revision, original.content);

    expect(result).toMatchObject({ status: "recovered", document: { content: remote }, recovery: { content: local } });
    expect(service.recovery(original.projectId, original.id)?.content).toEqual(local);
    const resolved = service.resolveRecovery(original.projectId, original.id, "use-recovery", 2);
    expect(resolved).toMatchObject({ revision: 3, content: local });
    expect(service.recovery(original.projectId, original.id)).toBeNull();
  });

  it("keeps a divergent recovery snapshot across a SQLite restart", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-recovery-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path);
    const project = store.createProject({ template: "chapters", projectTitle: "P" });
    const document = project.documents[0];
    const local = { schemaVersion: 1 as const, value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "local" }] }] } };
    store.saveDocumentRecovery(document.id, document.revision, local);
    store.close();

    const reopened = new SqliteStore(path);
    expect(reopened.getDocumentRecovery(document.id)).toMatchObject({ baseRevision: 1, content: local });
    reopened.close();
  });

  it.each(["sqlite", "memory"])("edits only the text of an active annotation in its project (%s)", (type) => {
    const store = type === "sqlite" ? new SqliteStore(":memory:") : new MemoryStore();
    try {
      const { project, documents } = store.createProject({ template: "single", projectTitle: "A" });
      const document = documents[0];
      const tag = store.saveTag(project.id, {
        text: "初稿",
        anchor: { documentId: document.id, revision: document.revision, from: 0, to: 0, quote: "" }
      });
      expect(() => store.updateAnnotation("other", tag.id, "无关")).toThrow();
      const edited = store.updateAnnotation(project.id, tag.id, "新想法");
      expect(edited).toEqual({ ...tag, text: "新想法" });
      expect(store.listAnnotations(document.id)).toEqual([edited]);
      expect(store.getDocument(document.id)).toEqual(document);
      store.deleteAnnotation(project.id, tag.id);
      expect(() => store.updateAnnotation(project.id, tag.id, "误改")).toThrow();
      expect(store.restoreAnnotation(project.id, tag.id)).toEqual(edited);
    } finally {
      if (store instanceof SqliteStore) store.close();
    }
  });

  it("does not delete an annotation through another project ID", () => {
    const store = new SqliteStore(":memory:");
    const first = store.createProject({ template: "chapters", projectTitle: "A" });
    const second = store.createProject({ template: "chapters", projectTitle: "B" });
    const document = first.documents[0];
    const tag = store.saveTag(first.project.id, {
      text: "note",
      anchor: { documentId: document.id, revision: document.revision, from: 0, to: 0, quote: "" }
    });

    expect(store.deleteAnnotation(second.project.id, tag.id)).toBe(false);
    expect(store.listAnnotations(document.id)).toHaveLength(1);
    store.close();
  });

  it("moves chapters to trash and restores content, annotations, order, and CAS state", () => {
    const folder = mkdtempSync(join(tmpdir(), "hobbes-trash-"));
    paths.push(folder);
    const path = join(folder, "project.sqlite");
    const store = new SqliteStore(path);
    const initial = store.createProject({ template: "chapters", projectTitle: "P" });
    const first = initial.documents[0];
    const withSecond = store.createDocument({
      projectId: initial.project.id,
      afterDocumentId: first.id,
      expectedStructureRevision: initial.project.structureRevision
    });
    const second = withSecond.documents[1];
    const content = { schemaVersion: 1 as const, value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "保留正文" }] }] } };
    const saved = store.saveDocument(second.id, content, second.revision);
    const annotation = store.saveTag(initial.project.id, {
      text: "保留标签",
      anchor: { documentId: second.id, revision: saved.revision, from: 0, to: 4, quote: "保留正文" }
    });

    const trashed = store.moveDocumentToTrash({
      projectId: initial.project.id,
      documentId: second.id,
      expectedStructureRevision: withSecond.project.structureRevision
    });
    expect(trashed.project.structureRevision).toBe(3);
    expect(trashed.documents.map((document) => document.id)).toEqual([first.id]);
    expect(store.getDocument(second.id)).toBeNull();
    expect(store.listAnnotations(second.id)).toEqual([]);
    expect(store.listTrashedDocuments(initial.project.id)[0]).toMatchObject({ id: second.id, content, revision: saved.revision });
    expect(() => store.saveDocument(second.id, content, saved.revision)).toThrow("Document not found");
    expect(() => store.restoreDocument({
      projectId: initial.project.id,
      documentId: second.id,
      expectedStructureRevision: withSecond.project.structureRevision
    })).toThrow("structure revision conflict");

    const restored = store.restoreDocument({
      projectId: initial.project.id,
      documentId: second.id,
      expectedStructureRevision: trashed.project.structureRevision
    });
    expect(restored.project.structureRevision).toBe(4);
    expect(restored.documents.map((document) => [document.id, document.order])).toEqual([[first.id, 0], [second.id, 1]]);
    expect(store.listAnnotations(second.id)).toEqual([annotation]);
    store.close();

    const reopened = new SqliteStore(path);
    expect(reopened.getProject(initial.project.id).documents.map((document) => document.id)).toEqual([first.id, second.id]);
    expect(reopened.listAnnotations(second.id)).toEqual([annotation]);
    reopened.close();
  });

  it("keeps one active chapter, rejects unresolved recovery, and never trashes a single manuscript", () => {
    const store = new MemoryStore();
    const initial = store.openProject();
    expect(() => store.moveDocumentToTrash({
      projectId: initial.project.id,
      documentId: initial.documents[0].id,
      expectedStructureRevision: initial.project.structureRevision
    })).toThrow("at least one active document");

    const withSecond = store.createDocument({
      projectId: initial.project.id,
      afterDocumentId: initial.documents[0].id,
      expectedStructureRevision: initial.project.structureRevision
    });
    store.saveDocumentRecovery(withSecond.documents[1].id, withSecond.documents[1].revision, withSecond.documents[1].content);
    expect(() => store.moveDocumentToTrash({
      projectId: initial.project.id,
      documentId: withSecond.documents[1].id,
      expectedStructureRevision: withSecond.project.structureRevision
    })).toThrow("unresolved recovery");
    store.deleteDocumentRecovery(withSecond.documents[1].id);
    expect(store.moveDocumentToTrash({
      projectId: initial.project.id,
      documentId: withSecond.documents[1].id,
      expectedStructureRevision: withSecond.project.structureRevision
    }).documents).toHaveLength(1);

    const single = store.createProject({ template: "single", projectTitle: "Single" });
    expect(() => store.moveDocumentToTrash({
      projectId: single.project.id,
      documentId: single.documents[0].id,
      expectedStructureRevision: single.project.structureRevision
    })).toThrow("cannot trash");
  });

  it("moves an individually deleted annotation to trash and restores it only with an active chapter", () => {
    const store = new MemoryStore();
    const initial = store.openProject();
    const document = initial.documents[0];
    const tag = store.saveTag(initial.project.id, {
      text: "标签",
      anchor: { documentId: document.id, revision: document.revision, from: 0, to: 0, quote: "" }
    });

    expect(store.deleteAnnotation(initial.project.id, tag.id)).toBe(true);
    expect(store.deleteAnnotation(initial.project.id, tag.id)).toBe(false);
    expect(store.listAnnotations(document.id)).toEqual([]);
    expect(store.listTrashedAnnotations(initial.project.id)).toEqual([expect.objectContaining({ id: tag.id, text: "标签" })]);
    expect(store.restoreAnnotation(initial.project.id, tag.id)).toEqual(tag);
    expect(store.listAnnotations(document.id)).toEqual([tag]);
  });

  it("does not separately trash an annotation after its chapter is trashed", () => {
    const store = new MemoryStore();
    const initial = store.openProject();
    const withSecond = store.createDocument({
      projectId: initial.project.id,
      afterDocumentId: initial.documents[0].id,
      expectedStructureRevision: initial.project.structureRevision
    });
    const document = withSecond.documents[1];
    const tag = store.saveTag(initial.project.id, {
      text: "标签",
      anchor: { documentId: document.id, revision: document.revision, from: 0, to: 0, quote: "" }
    });
    const trashed = store.moveDocumentToTrash({
      projectId: initial.project.id,
      documentId: document.id,
      expectedStructureRevision: withSecond.project.structureRevision
    });

    expect(store.deleteAnnotation(initial.project.id, tag.id)).toBe(false);
    expect(store.listTrashedAnnotations(initial.project.id)).toEqual([]);
    store.restoreDocument({
      projectId: initial.project.id,
      documentId: document.id,
      expectedStructureRevision: trashed.project.structureRevision
    });
    expect(store.listAnnotations(document.id)).toEqual([tag]);
  });
});
