import { describe, expect, it } from "vitest";
import type { ProjectData } from "../src/domain/project";
import { MemoryStore } from "../src/storage/MemoryStore";

function project(id: string, title: string, text: string, updatedAt: string): ProjectData {
  return {
    project: {
      id,
      title,
      manuscriptMode: "chapters",
      structureRevision: 1,
      createdAt: updatedAt,
      updatedAt
    },
    storyInfo: { projectId: id, title: `${title} novel`, description: "", revision: 1, updatedAt },
    documents: [{
      id: `${id}-document`,
      projectId: id,
      kind: "chapter",
      title: "",
      order: 0,
      content: {
        schemaVersion: 1,
        value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }
      },
      revision: 1,
      updatedAt
    }],
    annotations: [],
    memory: {
      generation: 1,
      files: [{
        path: "MEMORY.md",
        content: "# Project Memory\n",
        byteLength: 17,
        revision: 1,
        createdAt: updatedAt,
        updatedAt
      }]
    }
  };
}

describe("MemoryStore project isolation", () => {
  it("lists and reads multiple projects without leaking their documents", () => {
    const first = project("first", "First", "甲乙", "2026-08-01T00:00:00.000Z");
    const second = project("second", "Second", "two words", "2026-08-02T00:00:00.000Z");
    const store = new MemoryStore([first, second]);

    expect(store.listProjects()).toEqual([
      expect.objectContaining({ id: "second", projectTitle: "Second novel", wordCount: 2 }),
      expect.objectContaining({ id: "first", projectTitle: "First novel", wordCount: 2 })
    ]);
    expect(store.getProject("first").documents.map((document) => document.id)).toEqual(["first-document"]);
    expect(store.getProject("second").documents.map((document) => document.id)).toEqual(["second-document"]);
    expect(() => store.getProject("missing")).toThrow("Project not found");
  });
});
