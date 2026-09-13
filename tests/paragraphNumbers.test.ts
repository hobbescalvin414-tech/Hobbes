import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { projectManuscriptParagraphs } from "../src/domain/manuscript";
import { paragraphNumberDecorations } from "../src/renderer/src/editor/ParagraphNumbers";

const schema = getSchema([StarterKit]);
const p = (text: string) => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] });

describe("visible paragraph numbers", () => {
  it("matches tool numbering for headings, blanks, quotes, lists and hard breaks without changing content", () => {
    const json = { type: "doc", content: [
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "标题" }] }, p(""), p("第一段🌊"),
      { type: "blockquote", content: [p("引用")] },
      { type: "bulletList", content: [{ type: "listItem", content: [p("列表项")] }] },
      { type: "paragraph", content: [{ type: "text", text: "段内" }, { type: "hardBreak" }, { type: "text", text: "换行" }] }
    ] };
    const doc = schema.nodeFromJSON(json);
    const before = doc.toJSON();
    const decorations = paragraphNumberDecorations(doc).find().sort((left, right) => left.from - right.from);
    expect(decorations.map((decoration) => doc.nodeAt(decoration.from)?.textContent)).toEqual(["第一段🌊", "引用", "列表项", "段内换行"]);
    expect(decorations).toHaveLength(projectManuscriptParagraphs({ schemaVersion: 1, value: doc.toJSON() }).length);
    expect(doc.toJSON()).toEqual(before);
    expect(JSON.stringify(doc.toJSON())).not.toContain("paragraph-number");
  });
  it("recomputes paragraph positions on splits and restarts at each document", () => {
    const doc = schema.nodeFromJSON({ type: "doc", content: [p("甲乙"), p("丙")] });
    const state = EditorState.create({ schema, doc });
    const split = state.apply(state.tr.split(2));
    expect(paragraphNumberDecorations(split.doc).find()).toHaveLength(3);
    expect(paragraphNumberDecorations(doc).find()).toHaveLength(2);
    const single = schema.nodeFromJSON({ type: "doc", content: [p("另一章")] });
    expect(paragraphNumberDecorations(single).find()).toHaveLength(1);
  });
});
