import { describe, expect, it } from "vitest";
import {
  addTagSchema,
  closeReadySchema,
  clearMemorySchema,
  createDocumentSchema,
  createProjectSchema,
  editorPreferencesSchema,
  getMemorySchema,
  listTrashedDocumentsSchema,
  listTrashedTagsSchema,
  moveDocumentToTrashSchema,
  openProjectSchema,
  renameDocumentSchema,
  restoreDocumentSchema,
  restoreTagSchema,
  saveDocumentSchema,
  startStuckSchema,
  stuckActivityMessageSchema,
  updateStoryInfoSchema,
  getCruiseSchema,
  updateCruiseSettingsSchema,
  cruiseStatusSchema,
  developerLogEventSchema,
  developerLogSnapshotSchema,
  getDeveloperLogSchema
} from "../src/shared/ipc";

describe("IPC schemas", () => {
  it("accepts explicit quit only after the renderer save handshake", () => {
    expect(closeReadySchema.parse({ quit: true })).toEqual({ quit: true });
    expect(closeReadySchema.parse(undefined)).toBeUndefined();
    expect(closeReadySchema.safeParse({ quit: true, force: true }).success).toBe(false);
  });
  it("rejects an empty selection", () => {
    const result = startStuckSchema.safeParse({
      documentId: "chapter-1",
      requestId: "request-1",
      sessionId: "session-1",
      difficulty: "这里卡住了",
      from: 4,
      to: 4,
      quote: ""
    });

    expect(result.success).toBe(false);
  });

  it("requires a selection for a tag", () => {
    const result = addTagSchema.safeParse({
      documentId: "chapter-1",
      text: "记住这里的节奏",
      selection: null
    });

    expect(result.success).toBe(false);
  });

  it("requires the author to describe the difficulty before Stuck starts", () => {
    expect(startStuckSchema.safeParse({
      documentId: "chapter-1",
      requestId: "request-1",
      sessionId: "session-1",
      difficulty: "  ",
      from: 1,
      to: 2,
      quote: "字"
    }).success).toBe(false);
  });

  it("requires the client's expected document revision when saving", () => {
    expect(
      saveDocumentSchema.safeParse({
        id: "chapter-1",
        content: { schemaVersion: 1, value: { type: "doc" } }
      }).success
    ).toBe(false);
  });

  it("accepts only narrow product activity payloads", () => {
    expect(stuckActivityMessageSchema.safeParse({
      requestId: "request-1",
      activity: { phase: "question", status: "reading-manuscript", label: "正在阅读正文……" }
    }).success).toBe(true);
    expect(stuckActivityMessageSchema.safeParse({
      requestId: "request-2",
      activity: { phase: "note", status: "preparing-result", label: "正在整理文边标注……" }
    }).success).toBe(true);
    expect(stuckActivityMessageSchema.safeParse({
      requestId: "request-1",
      activity: { phase: "question", status: "reading-manuscript", label: "正在阅读正文……", rawArguments: { secret: true } }
    }).success).toBe(false);
  });

  it("strictly validates project and structure operations", () => {
    expect(openProjectSchema.safeParse({ projectId: "p", extra: true }).success).toBe(false);
    expect(createProjectSchema.safeParse({ template: "other" }).success).toBe(false);
    expect(createProjectSchema.safeParse({ template: "single", projectTitle: "x".repeat(1_001) }).success).toBe(false);
    expect(createDocumentSchema.safeParse({ projectId: "p", afterDocumentId: "d", expectedStructureRevision: 0 }).success).toBe(false);
    expect(renameDocumentSchema.safeParse({
      projectId: "p", documentId: "d", title: "", expectedStructureRevision: 1, order: 2
    }).success).toBe(false);
    expect(listTrashedDocumentsSchema.safeParse({ projectId: "p", extra: true }).success).toBe(false);
    expect(moveDocumentToTrashSchema.safeParse({
      projectId: "p", documentId: "d", expectedStructureRevision: 0
    }).success).toBe(false);
    expect(restoreDocumentSchema.safeParse({
      projectId: "p", documentId: "d", expectedStructureRevision: 1
    }).success).toBe(true);
    expect(listTrashedTagsSchema.safeParse({ projectId: "p" }).success).toBe(true);
    expect(restoreTagSchema.safeParse({ projectId: "p", id: "" }).success).toBe(false);
  });

  it("bounds StoryInfo and accepts only semantic editor preferences", () => {
    expect(updateStoryInfoSchema.safeParse({
      projectId: "p", title: "", description: "x".repeat(200_001), expectedRevision: 1
    }).success).toBe(false);
    expect(editorPreferencesSchema.safeParse({
      font: "Comic Sans", fontSize: "large", lineHeight: "loose", width: "wide"
    }).success).toBe(false);
    expect(editorPreferencesSchema.safeParse({
      font: "serif", fontSize: "standard", lineHeight: "comfortable", width: "standard"
    }).success).toBe(true);
  });

  it("requires a current document-Memory generation before clearing", () => {
    expect(getMemorySchema.safeParse({ projectId: "p" }).success).toBe(true);
    expect(getMemorySchema.safeParse({ projectId: "p", path: "MEMORY.md" }).success).toBe(false);
    const valid = { projectId: "p", expectedGeneration: 1, expectedFiles: [{ path: "MEMORY.md", revision: 1 }] };
    expect(clearMemorySchema.safeParse(valid).success).toBe(true);
    expect(clearMemorySchema.safeParse({ ...valid, expectedGeneration: 0 }).success).toBe(false);
    expect(clearMemorySchema.safeParse({ ...valid, path: "plot.md" }).success).toBe(false);
  });

  it("keeps cruise settings and status narrow and content-free", () => {
    expect(getCruiseSchema.safeParse({ projectId: "p" }).success).toBe(true);
    expect(updateCruiseSettingsSchema.safeParse({ projectId: "p", mode: "quiet", confirmed: true }).success).toBe(true);
    expect(updateCruiseSettingsSchema.safeParse({ projectId: "p", mode: "companion" }).success).toBe(false);
    expect(cruiseStatusSchema.safeParse({
      projectId: "p", mode: "quiet", lastStatus: "running", sessionRunCount: 1,
      activity: "maintaining-memory", label: "Hobbes 正在整理他对故事的理解……"
    }).success).toBe(true);
    expect(cruiseStatusSchema.safeParse({
      projectId: "p", mode: "quiet", lastStatus: "running", sessionRunCount: 1,
      activity: "maintaining-memory", label: "Hobbes 正在整理他对故事的理解……", tokenCount: 42
    }).success).toBe(false);
  });

  it("validates the development log boundary", () => {
    expect(getDeveloperLogSchema.safeParse({ projectId: "p" }).success).toBe(true);
    const event = {
      id: "event",
      occurredAt: "2026-09-04T12:00:00.000Z",
      source: "scheduler",
      kind: "scheduler.waiting",
      summary: "等待下一次巡航",
      projectId: "p",
      level: "info"
    };
    expect(developerLogEventSchema.safeParse(event).success).toBe(true);
    expect(developerLogSnapshotSchema.safeParse({ available: true, events: [event] }).success).toBe(true);
    expect(developerLogEventSchema.safeParse({ ...event, rawApiKey: "secret" }).success).toBe(false);
  });
});
