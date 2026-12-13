import type { JsonValue } from "../shared/json";
import type { DocumentContent } from "./document";

const BLOCK_TYPES = new Set(["paragraph", "heading", "blockquote", "listItem"]);

export type ManuscriptBlock = {
  id: string;
  text: string;
  startUtf16: number;
  endUtf16: number;
  startCodePoint: number;
  endCodePoint: number;
};

export type ManuscriptProjection = {
  text: string;
  blocks: readonly ManuscriptBlock[];
  proseMirrorToUtf16: ReadonlyMap<number, number>;
};

type NodeValue = Record<string, JsonValue>;

export type ManuscriptParagraph = {
  number: number;
  text: string;
  startChar: number;
  endChar: number;
};

export function isNumberedManuscriptParagraph(type: string, text: string): boolean {
  return (type === "paragraph" || type === "codeBlock") && text.trim().length > 0;
}

/** Natural paragraphs in reading order. Headings and empty paragraphs keep their
 * place in the canonical text, but do not consume a paragraph number. */
export function projectManuscriptParagraphs(content: DocumentContent): ManuscriptParagraph[] {
  const root = objectValue(content.value);
  const paragraphs: ManuscriptParagraph[] = [];
  function visit(node: NodeValue | undefined, startChar: number): void {
    if (!node) return;
    const text = renderNode(node);
    if (node.type === "paragraph" || node.type === "codeBlock") {
      if (isNumberedManuscriptParagraph(String(node.type), text)) paragraphs.push({ number: paragraphs.length + 1, text, startChar, endChar: startChar + [...text].length });
      return;
    }
    if (node.type === "heading") return;
    const children = childNodes(node);
    let offset = startChar;
    children.forEach((child, index) => {
      if (index > 0 && separates(children[index - 1], child)) offset += 1;
      visit(child, offset);
      offset += [...renderNode(child)].length;
    });
  }
  visit(root, 0);
  return paragraphs;
}

export function projectManuscript(content: DocumentContent): ManuscriptProjection {
  const root = objectValue(content.value);
  const text = renderNode(root);
  const proseMirrorToUtf16 = new Map<number, number>();
  mapPositions(root, 0, 0, true, proseMirrorToUtf16);
  const children = childNodes(root);
  const blocks: ManuscriptBlock[] = [];
  let startUtf16 = 0;

  children.forEach((child, index) => {
    if (index > 0 && separates(children[index - 1], child)) startUtf16 += 1;
    const blockText = renderNode(child);
    const endUtf16 = startUtf16 + blockText.length;
    blocks.push({
      id: `block-${index}`,
      text: blockText,
      startUtf16,
      endUtf16,
      startCodePoint: utf16OffsetToCodePointOffset(text, startUtf16),
      endCodePoint: utf16OffsetToCodePointOffset(text, endUtf16)
    });
    startUtf16 = endUtf16;
  });

  if (blocks.length === 0) {
    blocks.push({ id: "block-0", text, startUtf16: 0, endUtf16: text.length, startCodePoint: 0, endCodePoint: [...text].length });
  }

  return { text, blocks, proseMirrorToUtf16 };
}

export function getDocumentText(content: DocumentContent): string {
  return renderNode(objectValue(content.value));
}

export function normalizeManuscriptWhitespace(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

export function proseMirrorPositionToUtf16Offset(content: DocumentContent, position: number): number {
  if (!Number.isInteger(position) || position < 0) throw new Error("ProseMirror position must be a non-negative integer");
  const projection = projectManuscript(content);
  const offset = projection.proseMirrorToUtf16.get(position);
  if (offset === undefined) throw new Error("Selection position is outside the current document");
  return offset;
}

export function manuscriptSelectionMatches(
  content: DocumentContent,
  selection: { from: number; to: number; quote: string }
): boolean {
  if (!selection.quote.trim() || selection.to <= selection.from) return false;
  try {
    const projection = projectManuscript(content);
    const from = projection.proseMirrorToUtf16.get(selection.from);
    const to = projection.proseMirrorToUtf16.get(selection.to);
    if (from === undefined || to === undefined) return false;
    utf16OffsetToCodePointOffset(projection.text, from);
    utf16OffsetToCodePointOffset(projection.text, to);
    return normalizeManuscriptWhitespace(projection.text.slice(from, to))
      === normalizeManuscriptWhitespace(selection.quote);
  } catch {
    return false;
  }
}

export function utf16OffsetToCodePointOffset(text: string, offset: number): number {
  assertUtf16Boundary(text, offset);
  return [...text.slice(0, offset)].length;
}

export function codePointOffsetToUtf16Offset(text: string, offset: number): number {
  if (!Number.isInteger(offset) || offset < 0) throw new Error("Code-point offset must be a non-negative integer");
  const characters = [...text];
  if (offset > characters.length) throw new Error("Code-point offset is outside the text");
  return characters.slice(0, offset).join("").length;
}

export function currentManuscript(content: DocumentContent) {
  let text = "";
  let hasStrikes = false;
  visitManuscriptText(content, (part, struck) => {
    if (struck) hasStrikes = true;
    else text += part;
  });
  return { text, hasStrikes };
}

export function visitManuscriptText(content: DocumentContent, append: (text: string, struck: boolean) => void): void {
  visitText(objectValue(content.value), append);
}

function visitText(node: NodeValue | undefined, append: (text: string, struck: boolean) => void): void {
  if (!node) return;
  if (typeof node.text === "string") {
    const struck = Array.isArray(node.marks) && node.marks.some(mark => objectValue(mark)?.type === "strike");
    return append(node.text, struck);
  }
  if (node.type === "hardBreak") return append("\n", false);
  const children = childNodes(node);
  children.forEach((child, index) => {
    if (index > 0 && separates(children[index - 1], child)) append("\n", false);
    visitText(child, append);
  });
}

function renderNode(node: NodeValue | undefined): string {
  let text = "";
  visitText(node, part => { text += part; });
  return text;
}

function mapPositions(
  node: NodeValue | undefined,
  nodeStart: number,
  outputStart: number,
  isDocument: boolean,
  positions: Map<number, number>
): void {
  if (!node) return;
  positions.set(nodeStart, outputStart);
  if (typeof node.text === "string") {
    for (let offset = 0; offset <= node.text.length; offset += 1) {
      positions.set(nodeStart + offset, outputStart + offset);
    }
    return;
  }

  const children = childNodes(node);
  let childPosition = isDocument ? nodeStart : nodeStart + 1;
  let childOutput = outputStart;
  children.forEach((child, index) => {
    if (index > 0 && separates(children[index - 1], child)) childOutput += 1;
    mapPositions(child, childPosition, childOutput, false, positions);
    childPosition += nodeSize(child);
    childOutput += renderNode(child).length;
    positions.set(childPosition, childOutput);
  });
  positions.set(isDocument ? childPosition : nodeStart + nodeSize(node), childOutput);
}

function nodeSize(node: NodeValue): number {
  if (typeof node.text === "string") return node.text.length;
  const contentSize = childNodes(node).reduce((total, child) => total + nodeSize(child), 0);
  return node.type === "doc" ? contentSize : contentSize + 2;
}

function childNodes(node: NodeValue | undefined): NodeValue[] {
  if (!node || !Array.isArray(node.content)) return [];
  return node.content.map(objectValue).filter((child): child is NodeValue => child !== undefined);
}

function separates(left: NodeValue, right: NodeValue): boolean {
  return BLOCK_TYPES.has(String(left.type)) || BLOCK_TYPES.has(String(right.type));
}

function objectValue(value: JsonValue | undefined): NodeValue | undefined {
  return value && !Array.isArray(value) && typeof value === "object" ? value : undefined;
}

function assertUtf16Boundary(text: string, offset: number): void {
  if (!Number.isInteger(offset) || offset < 0 || offset > text.length) {
    throw new Error("UTF-16 offset is outside the text");
  }
  if (offset > 0 && offset < text.length) {
    const previous = text.charCodeAt(offset - 1);
    const current = text.charCodeAt(offset);
    if (previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff) {
      throw new Error("UTF-16 offset splits a surrogate pair");
    }
  }
}
