import { describe, expect, it } from "vitest";
import { emptyDocumentContent } from "../src/domain/document";
import { fromEditorContent, toEditorContent } from "../src/renderer/src/editor/content";

describe("editor content adapter", () => {
  it("keeps versioned document JSON on a round trip", () => {
    const content = emptyDocumentContent();

    expect(fromEditorContent(toEditorContent(content))).toEqual(content);
  });
});
