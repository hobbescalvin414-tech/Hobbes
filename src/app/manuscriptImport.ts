import { getSchema, type JSONContent } from "@tiptap/core";
import { DOMParser } from "@tiptap/pm/model";
import { StarterKit } from "@tiptap/starter-kit";
import JSZip from "jszip";
import { paragraphAlignment } from "../shared/formatting";
import { SaxesParser } from "saxes";
import { getDocumentText, type DocumentContent } from "../domain/document";

type Chapter = { title: string; content: DocumentContent };

export async function parseManuscript(fileName: string, bytes: Buffer): Promise<{ single: DocumentContent; chapters: Chapter[] }> {
  let blocks: JSONContent[];
  if (/\.docx$/i.test(fileName)) {
    try {
      blocks = await wordBlocks(bytes);
    } catch {
      throw new Error("无法读取 Word 文档，请另存为未加密的 .docx 后重试。");
    }
  } else if (/\.(md|markdown)$/i.test(fileName)) {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("请用 UTF-8 编码保存 Markdown 文件。");
    }
    blocks = await markdownBlocks(text);
  } else {
    throw new Error("请选择 Word 或 Markdown 文件。");
  }
  const single = documentFrom(blocks);
  if (!getDocumentText(single).trim()) throw new Error("文件中没有可导入的正文。");
  return { single, chapters: splitChapters(blocks) };
}

function documentFrom(blocks: JSONContent[]): DocumentContent {
  return { schemaVersion: 1, value: { type: "doc", content: blocks.length ? blocks : [{ type: "paragraph" }] } };
}

function splitChapters(blocks: JSONContent[]): Chapter[] {
  const titles = blocks.map((block) => block.type === "heading" || block.type === "paragraph"
    ? getDocumentText(documentFrom([block])).trim() : "");
  const named = /^(?:第[零〇一二三四五六七八九十百千万两0-9０-９]+[章回节卷部篇]|序章|序言|楔子|尾声|终章|番外|后记)(?:$|[\s·：:—【（「《-])/u;
  const starts = new Set(titles.flatMap((title, i) => title.length <= 100 && named.test(title) ? [i] : []));
  const headings = blocks.flatMap((block, i) => block.type === "heading" && titles[i] ? [i] : []);
  const level = (i: number) => Number(blocks[i].attrs?.level);
  const levels = [...new Set(headings.filter((i) => starts.has(i)).map(level))];
  if (!starts.size && headings.length) {
    // One book title above multiple chapter headings is common.
    const ordered = [...new Set(headings.map(level))].sort((a, b) => a - b);
    levels.push(ordered.find((n) => headings.filter((i) => level(i) === n).length > 1) ?? ordered[0]);
  }
  for (const i of headings) if (levels.includes(level(i))) starts.add(i);
  if (!starts.size) return [];
  const sorted = [...starts].sort((a, b) => a - b);
  const chapters = sorted.map((start, i) => ({
    title: titles[start],
    content: documentFrom(blocks.slice(start + 1, sorted[i + 1]))
  }));
  const before = documentFrom(blocks.slice(0, sorted[0]));
  if (getDocumentText(before).trim()) chapters.unshift({ title: "前言", content: before });
  return chapters;
}

async function markdownBlocks(text: string): Promise<JSONContent[]> {
  const [{ marked }, { JSDOM }] = await Promise.all([import("marked"), import("jsdom")]);
  const html = marked.parse(text, { async: false, breaks: true });
  // Parse inert markup into the editor's own schema. Keep link labels and image captions as text.
  const { window } = new JSDOM(html);
  try {
    const body = window.document.body;
    body.querySelectorAll("script,style,iframe,object,template").forEach((el) => el.remove());
    body.querySelectorAll("a").forEach((el) => el.removeAttribute("href"));
    body.querySelectorAll("img").forEach((el) => el.replaceWith(el.alt));
    const doc = DOMParser.fromSchema(getSchema([StarterKit, paragraphAlignment])).parse(body, { preserveWhitespace: true });
    const blocks: JSONContent[] = doc.toJSON().content;
    // A novel often uses a single newline between paragraphs, including chapter titles.
    return blocks.flatMap((block) => {
      if (block.type !== "paragraph") return [block];
      const lines: JSONContent[] = [{ ...block, content: [] }];
      for (const part of block.content ?? []) {
        if (part.type === "hardBreak") lines.push({ ...block, content: [] });
        else lines.at(-1)!.content!.push(part);
      }
      return lines;
    });
  } finally { window.close(); }
}

const wordMarks: Record<string, string> = { b: "bold", i: "italic", strike: "strike", u: "underline" };

async function wordBlocks(bytes: Buffer): Promise<JSONContent[]> {
  const zip = await JSZip.loadAsync(bytes);
  const styles = new Map<string, string>();
  const styleXml = await zip.file("word/styles.xml")?.async("string");
  if (styleXml) {
    let id = "";
    const styleParser = new SaxesParser();
    styleParser.on("opentag", ({ name, attributes }) => {
      if (name === "w:style") id = attributes["w:styleId"];
      if (name === "w:name") styles.set(id, attributes["w:val"]);
    });
    styleParser.write(styleXml).close();
  }
  const blocks: JSONContent[] = [];
  let paragraph: JSONContent | undefined;
  let marks: { type: string }[] = [];
  let skipped = 0;
  let inText = false;
  const parser = new SaxesParser();
  parser.on("opentag", ({ name, attributes }) => {
    if (skipped || ["w:del", "w:moveFrom", "w:drawing", "w:pict", "w:rPrChange", "w:pPrChange"].includes(name)) {
      skipped++;
      return;
    }
    const value = attributes["w:val"];
    if (name === "w:p") paragraph = { type: "paragraph", content: [] };
    if (!paragraph) return;
    if (name === "w:pStyle") {
      const level = /^(?:heading|标题)\s*([1-6])$/iu.exec(styles.get(value) ?? value);
      if (level) {
        paragraph.type = "heading";
        paragraph.attrs = { ...paragraph.attrs, level: Number(level[1]) };
      }
    }
    if (name === "w:jc" && value === "center") paragraph.attrs = { ...paragraph.attrs, textAlign: "center" };
    if (name === "w:r") marks = [];
    const mark = wordMarks[name.slice(2)];
    if (mark && !["false", "0", "none", "off"].includes(value)) marks.push({ type: mark });
    if (name === "w:t") inText = true;
    if (name === "w:tab") paragraph.content!.push({ type: "text", text: "\t" });
    if (name === "w:br" || name === "w:cr") paragraph.content!.push({ type: "hardBreak" });
  });
  parser.on("text", (text) => {
    if (inText && !skipped && text) paragraph?.content!.push({ type: "text", text, ...(marks.length ? { marks } : {}) });
  });
  parser.on("closetag", ({ name }) => {
    if (skipped) { skipped--; return; }
    if (name === "w:t") inText = false;
    if (name === "w:p" && paragraph) {
      blocks.push(paragraph);
      paragraph = undefined;
    }
  });
  parser.write(await zip.file("word/document.xml")!.async("string")).close();
  return blocks;
}
