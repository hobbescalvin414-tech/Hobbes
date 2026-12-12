import { describe, expect, it } from "vitest";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import JSZip from "jszip";
import { parseManuscript } from "../src/app/manuscriptImport";
import { getDocumentText } from "../src/domain/document";

describe("import a manuscript", () => {
  it("keeps the preface and inline formatting when splitting Markdown", async () => {
    const input = "\uFEFF# 书名\r\n\r\n序文。\r\n\r\n## 风\r\n\r\n**起风**了。\r\n\r\n## 雨\r\n\r\n[下雨](https://example.org)了。";
    const { single, chapters } = await parseManuscript("书.MD", Buffer.from(input));
    expect(getDocumentText(single)).toBe("书名\n序文。\n风\n起风了。\n雨\n下雨了。");
    expect(chapters.map((chapter) => chapter.title)).toEqual(["前言", "风", "雨"]);
    expect(JSON.stringify(chapters[1].content)).toContain('"bold"');
    expect(getDocumentText(chapters[2].content)).toBe("下雨了。");
  });

  it("recognizes chapter lines in prose, including single newlines", async () => {
    const { chapters } = await parseManuscript("书.md", Buffer.from("第一章\n天还没亮。\n第二章 雪\n天亮了。"));
    expect(chapters.map(({ title, content }) => [title, getDocumentText(content)])).toEqual([
      ["第一章", "天还没亮。"], ["第二章 雪", "天亮了。"]
    ]);
    const plain = await parseManuscript("书.md", Buffer.from("　　正文。"));
    expect(plain.chapters).toHaveLength(0);
    expect(getDocumentText(plain.single)).toBe("　　正文。");
  });

  it("reads Word headings, run breaks and visible revisions, excluding deleted text and comments", async () => {
    const doc = new Document({ sections: [{ children: [
      new Paragraph({ heading: HeadingLevel.HEADING_1, text: "风" }),
      new Paragraph({ children: [new TextRun({ text: "天", bold: true }), new TextRun({ break: 1, text: "明。" })] }),
      new Paragraph({ heading: HeadingLevel.HEADING_1, text: "雨" }),
      new Paragraph("替换")
    ] }] });
    const zip = await JSZip.loadAsync(await Packer.toBuffer(doc));
    const xml = await zip.file("word/document.xml")!.async("string");
    zip.file("word/document.xml", xml.replace(/<w:r><w:t[^>]*>替换<\/w:t><\/w:r>/, `
      <w:del><w:r><w:delText>删除</w:delText></w:r></w:del>
      <w:moveFrom><w:r><w:t>移出</w:t></w:r></w:moveFrom>
      <w:ins><w:r><w:t>插入</w:t></w:r></w:ins>`));
    zip.file("word/comments.xml", "<w:comments><w:t>批注</w:t></w:comments>");
    const { single, chapters } = await parseManuscript("书.docx", await zip.generateAsync({ type: "nodebuffer" }));
    expect(getDocumentText(single)).toBe("风\n天\n明。\n雨\n插入");
    expect(chapters.map(({ title }) => title)).toEqual(["风", "雨"]);
    expect(JSON.stringify(chapters[0].content)).toContain('"bold"');
  });

  it("rejects broken Word files and empty manuscripts", async () => {
    await expect(parseManuscript("书.docx", Buffer.from("bad"))).rejects.toThrow("Word");
    await expect(parseManuscript("书.md", Buffer.from("  "))).rejects.toThrow("正文");
  });
});
