import {
  AlignmentType, BorderStyle, Document, ExternalHyperlink, HeadingLevel, LevelFormat, Packer, Paragraph, TextRun,
  type INumberingOptions, type IParagraphOptions, type ParagraphChild
} from "docx";
import { exportNode, type ExportNode, type ManuscriptExport } from "./manuscriptExport";

export async function exportDocx(snapshot: ManuscriptExport): Promise<Buffer> {
  const paragraphs: Paragraph[] = [];
  const numbering: { reference: string; levels: INumberingOptions["config"][number]["levels"] }[] = [];
  const addText = (text: string, heading?: IParagraphOptions["heading"]): void => {
    paragraphs.push(new Paragraph({ children: lines(text), heading }));
  };
  if (snapshot.options.includeTitle && snapshot.title) addText(snapshot.title, HeadingLevel.TITLE);
  if (snapshot.options.includeStoryInfo && snapshot.description) addText(snapshot.description);

  const append = (node: ExportNode, options: IParagraphOptions = {}, listDepth = 0): void => {
    const children = node.content ?? [];
    switch (node.type) {
      case "paragraph":
      case "heading":
      case "codeBlock":
        paragraphs.push(new Paragraph({
          ...options,
          ...(node.attrs?.textAlign === "center" ? { alignment: AlignmentType.CENTER } : {}),
          ...(node.type === "heading" ? { heading: heading(Number(node.attrs?.level)) } : {}),
          children: inline(children, node.type === "codeBlock")
        }));
        break;
      case "horizontalRule":
        paragraphs.push(new Paragraph({ ...options, border: { bottom: { style: BorderStyle.SINGLE, color: "999999", size: 4 } } }));
        break;
      case "blockquote":
        children.forEach((child) => append(child, { ...options, indent: { left: 720 }, border: { left: { style: BorderStyle.SINGLE, color: "BBBBBB", size: 8, space: 10 } } }, listDepth));
        break;
      case "bulletList":
      case "orderedList": {
        const reference = `list-${numbering.length}`;
        numbering.push({ reference, levels: [{ level: 0, format: node.type === "bulletList" ? LevelFormat.BULLET : LevelFormat.DECIMAL,
          text: node.type === "bulletList" ? "•" : "%1.", start: Number(node.attrs?.start) || 1, alignment: AlignmentType.LEFT,
          style: { paragraph: { indent: { left: 720 * (listDepth + 1), hanging: 360 } } } }] });
        for (const item of children) {
          (item.content ?? []).forEach((child, index) => append(child, index === 0
            ? { ...options, indent: undefined, numbering: { reference, level: 0 } }
            : { ...options, numbering: undefined, indent: { left: 720 * (listDepth + 1) } }, listDepth + 1));
        }
        break;
      }
      default: children.forEach((child) => append(child, options, listDepth));
    }
  };
  for (const document of snapshot.documents) {
    if (snapshot.chapters) addText(document.title, HeadingLevel.HEADING_1);
    append(exportNode(document.content.value));
  }
  if (snapshot.annotations.length) {
    addText("作者批注", HeadingLevel.HEADING_1);
    for (const annotation of snapshot.annotations) {
      const document = snapshot.documents.find((item) => item.id === annotation.documentId)!;
      if (snapshot.chapters) addText(document.title, HeadingLevel.HEADING_2);
      addText(`原文：${annotation.anchor.quote}`);
      addText(`批注：${annotation.text}`);
    }
  }
  return Packer.toBuffer(new Document({
    creator: "Hobbes",
    title: snapshot.options.includeTitle ? snapshot.title : undefined,
    numbering: { config: numbering },
    styles: { default: { document: { run: { font: "Songti SC", size: 24 }, paragraph: { spacing: { after: 160, line: 360 } } } } },
    sections: [{ children: paragraphs }]
  }));
}

function heading(level: number): IParagraphOptions["heading"] {
  return [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6][Math.max(0, Math.min(5, (level || 1) - 1))];
}

function lines(text: string): TextRun[] {
  return text.split("\n").map((line, index) => new TextRun({ text: line, break: index ? 1 : undefined }));
}

function inline(nodes: ExportNode[], code = false): ParagraphChild[] {
  return nodes.flatMap((node): ParagraphChild[] => {
    if (node.type === "hardBreak") return [new TextRun({ break: 1 })];
    if (node.type !== "text") return inline(node.content ?? [], code);
    const marks = node.marks ?? [];
    const has = (type: string): boolean => marks.some((mark) => mark.type === type);
    const runs = (node.text ?? "").split("\n").map((text, index) => new TextRun({
      text, break: index ? 1 : undefined, bold: has("bold"), italics: has("italic"), strike: has("strike"),
      underline: has("underline") ? {} : undefined, font: code || has("code") ? "Courier New" : undefined
    }));
    const link = marks.find((mark) => mark.type === "link")?.attrs?.href;
    return typeof link === "string" ? [new ExternalHyperlink({ link, children: runs })] : runs;
  });
}
