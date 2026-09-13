import { describe, expect, it } from "vitest";
import type { DocumentContent } from "../src/domain/document";
import { emptyDocumentContent, getDocumentText } from "../src/domain/document";
import {
  codePointOffsetToUtf16Offset,
  projectManuscript,
  projectManuscriptParagraphs,
  proseMirrorPositionToUtf16Offset,
  utf16OffsetToCodePointOffset
} from "../src/domain/manuscript";
import { countManuscriptWords } from "../src/domain/wordCount";

function content(value: DocumentContent["value"]): DocumentContent {
  return { schemaVersion: 1, value };
}

describe("canonical manuscript projection", () => {
  it("numbers natural paragraphs through quotes and lists while preserving canonical offsets", () => {
    const manuscript = content({ type: "doc", content: [
      { type: "heading", content: [{ type: "text", text: "章内标题" }] },
      { type: "paragraph" },
      { type: "paragraph", content: [{ type: "text", text: " 🌊开头" }, { type: "hardBreak" }, { type: "text", text: "接着说 " }] },
      { type: "blockquote", content: [
        { type: "paragraph", content: [{ type: "text", text: "引言" }] },
        { type: "paragraph", content: [{ type: "text", text: "  " }] },
        { type: "bulletList", content: [
          { type: "listItem", content: [
            { type: "paragraph", content: [{ type: "text", text: "第一项" }] },
            { type: "paragraph", content: [{ type: "text", text: "同一项另一段" }] }
          ] }
        ] }
      ] },
      { type: "paragraph", content: [{ type: "text", text: "结尾" }] }
    ] });
    const before = structuredClone(manuscript);
    const paragraphs = projectManuscriptParagraphs(manuscript);
    expect(paragraphs.map(({ number, text }) => ({ number, text }))).toEqual([
      { number: 1, text: " 🌊开头\n接着说 " },
      { number: 2, text: "引言" },
      { number: 3, text: "第一项" },
      { number: 4, text: "同一项另一段" },
      { number: 5, text: "结尾" }
    ]);
    const characters = [...getDocumentText(manuscript)];
    for (const paragraph of paragraphs) {
      expect(characters.slice(paragraph.startChar, paragraph.endChar).join("")).toBe(paragraph.text);
    }
    expect(manuscript).toEqual(before);
    expect(projectManuscriptParagraphs(emptyDocumentContent())).toEqual([]);
  });

  it("keeps a new manuscript empty without persisted guidance", () => {
    const empty = emptyDocumentContent();

    expect(empty).toEqual({
      schemaVersion: 1,
      value: { type: "doc", content: [{ type: "paragraph" }] }
    });
    expect(getDocumentText(empty)).toBe("");
  });

  it("separates blocks and hard breaks without trimming author whitespace", () => {
    const manuscript = content({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "  开头" }] },
        {
          type: "heading",
          content: [
            { type: "text", text: "中间" },
            { type: "hardBreak" },
            { type: "text", text: "换行" }
          ]
        },
        { type: "blockquote", content: [{ type: "paragraph", content: [{ type: "text", text: "结尾  " }] }] }
      ]
    });

    const projection = projectManuscript(manuscript);

    expect(projection.text).toBe("  开头\n中间\n换行\n结尾  ");
    expect(projection.blocks).toEqual([
      expect.objectContaining({ id: "block-0", text: "  开头", startUtf16: 0, endUtf16: 4 }),
      expect.objectContaining({ id: "block-1", text: "中间\n换行", startUtf16: 5, endUtf16: 10 }),
      expect.objectContaining({ id: "block-2", text: "结尾  ", startUtf16: 11, endUtf16: 15 })
    ]);
  });

  it("preserves empty blocks and separates list items", () => {
    const manuscript = content({
      type: "doc",
      content: [
        { type: "paragraph" },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "甲" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "乙" }] }] }
          ]
        },
        { type: "paragraph" }
      ]
    });

    expect(getDocumentText(manuscript)).toBe("\n甲\n乙\n");
  });

  it("does not alter previously persisted instructional text", () => {
    const legacy = content({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "从这里开始写你的故事。" }] }]
    });

    expect(getDocumentText(legacy)).toBe("从这里开始写你的故事。");
  });

  it("maps ProseMirror positions and Unicode code-point offsets around emoji", () => {
    const manuscript = content({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "A🌊B" }] },
        { type: "paragraph", content: [{ type: "text", text: "中" }] }
      ]
    });

    expect(proseMirrorPositionToUtf16Offset(manuscript, 1)).toBe(0);
    expect(proseMirrorPositionToUtf16Offset(manuscript, 4)).toBe(3);
    expect(proseMirrorPositionToUtf16Offset(manuscript, 7)).toBe(5);
    expect(utf16OffsetToCodePointOffset("A🌊B", 3)).toBe(2);
    expect(codePointOffsetToUtf16Offset("A🌊B", 2)).toBe(3);
    expect(() => utf16OffsetToCodePointOffset("A🌊B", 2)).toThrow("surrogate pair");
  });
});

describe("manuscript word count", () => {
  it("counts CJK code points and non-CJK letter/number runs", () => {
    expect(countManuscriptWords("你好 world 2026！カタカナ 한글")).toBe(2 + 1 + 1 + 4 + 2);
    expect(countManuscriptWords("abc中def")).toBe(3);
  });

  it("ignores whitespace, punctuation, and emoji", () => {
    expect(countManuscriptWords("  🌊——... \n")).toBe(0);
  });
});
