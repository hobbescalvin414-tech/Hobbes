import type { EditorView } from "@tiptap/pm/view";
import { describe, expect, it, vi } from "vitest";
import { emptyDocumentContent } from "../src/domain/document";
import { fromEditorContent, toEditorContent } from "../src/renderer/src/editor/content";
import { handleManuscriptTab, selectionPayload } from "../src/renderer/src/editor/Editor";

describe("editor content adapter", () => {
  it("keeps versioned document JSON on a round trip", () => {
    const content = emptyDocumentContent();

    expect(fromEditorContent(toEditorContent(content))).toEqual(content);
  });

  it("does not persist the empty-manuscript guidance as text", () => {
    expect(JSON.stringify(emptyDocumentContent())).not.toContain("从这里开始写你的故事");
  });

  it("removes presentation coordinates before sending a selection through IPC", () => {
    const positionedSelection = { from: 2, to: 4, quote: "文本", x: 120, y: 80 };
    expect(selectionPayload(positionedSelection)).toEqual({
      from: 2,
      to: 4,
      quote: "文本"
    });
  });

  it("uses Tab for a two-character manuscript indent instead of moving focus", () => {
    const insertText = vi.fn();
    const dispatch = vi.fn();
    const transaction = { insertText: (text: string, from: number, to: number) => {
      insertText(text, from, to);
      return transaction;
    } };
    const view = {
      state: { selection: { from: 3, to: 5 }, tr: transaction },
      dispatch
    } as unknown as EditorView;
    const preventDefault = vi.fn();

    expect(handleManuscriptTab(view, { key: "Tab", shiftKey: false, preventDefault } as unknown as KeyboardEvent)).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(insertText).toHaveBeenCalledWith("　　", 3, 5);
    expect(dispatch).toHaveBeenCalledWith(transaction);
  });

  it("uses Shift+Tab to remove one manuscript indent", () => {
    const remove = vi.fn();
    const dispatch = vi.fn();
    const transaction = { delete: (from: number, to: number) => {
      remove(from, to);
      return transaction;
    } };
    const view = {
      state: {
        selection: { from: 5, to: 5 },
        doc: { textBetween: () => "　　" },
        tr: transaction
      },
      dispatch
    } as unknown as EditorView;

    expect(handleManuscriptTab(view, { key: "Tab", shiftKey: true, preventDefault: vi.fn() } as unknown as KeyboardEvent)).toBe(true);
    expect(remove).toHaveBeenCalledWith(3, 5);
    expect(dispatch).toHaveBeenCalledWith(transaction);
  });
});
