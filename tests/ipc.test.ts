import { describe, expect, it } from "vitest";
import { addTagSchema, saveDocumentSchema, startStuckSchema } from "../src/shared/ipc";

describe("IPC schemas", () => {
  it("rejects an empty selection", () => {
    const result = startStuckSchema.safeParse({
      documentId: "chapter-1",
      requestId: "request-1",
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

  it("requires the client's expected document revision when saving", () => {
    expect(
      saveDocumentSchema.safeParse({
        id: "chapter-1",
        content: { schemaVersion: 1, value: { type: "doc" } }
      }).success
    ).toBe(false);
  });
});
