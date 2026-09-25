import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getDocumentText, type Document } from "../../domain/document";
import { projectManuscriptParagraphs, proseMirrorPositionToUtf16Offset, utf16OffsetToCodePointOffset } from "../../domain/manuscript";
import type { ProjectData } from "../../domain/project";
import type { Store } from "../../storage/Store";
import type { ProjectContext, SourceVersion } from "../types";

const CURSOR_SECRET = randomBytes(32);

export type Cursor = {
  version: 1;
  tool: string;
  projectId: string;
  fingerprint: string;
  offset: number;
  documentIndex?: number;
  query?: string;
};

type EncodedCursor = Cursor & { digest: string };

export interface ProjectContextReader {
  read(projectId: string): ProjectData;
}

export function createStoreProjectReader(store: Store): ProjectContextReader {
  return {
    read(projectId) {
      return store.getProject(projectId);
    }
  };
}

export function readProject(reader: ProjectContextReader, project: ProjectContext): ProjectData {
  const data = project.snapshot ? structuredClone(project.snapshot) : reader.read(project.projectId);
  if (data.project.id !== project.projectId) throw new Error("项目快照属于另一个项目");
  currentDocument(data, project);
  return data;
}

export function safeRead(reader: ProjectContextReader, project: ProjectContext) {
  try { return { ok: true as const, value: readProject(reader, project) }; }
  catch (cause) {
    return {
      ok: false as const,
      error: invalid("stale-project-context", cause instanceof Error ? cause.message : "项目上下文无效")
    };
  }
}

export function currentDocument(data: ProjectData, project: ProjectContext): Document {
  const document = data.documents.find((item) => item.id === project.currentDocumentId && item.projectId === project.projectId);
  if (!document) throw new Error("当前文档不属于当前项目");
  if (document.revision !== project.currentDocumentRevision) throw new Error("当前文档版本已过期");
  return document;
}

export function projectDocument(data: ProjectData, documentId: string): Document {
  const document = data.documents.find((item) => item.id === documentId && item.projectId === data.project.id);
  if (!document) throw new Error("文档不属于当前项目");
  return document;
}

export function orderedDocuments(data: ProjectData): Document[] {
  return [...data.documents].filter((item) => item.projectId === data.project.id).sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
}

export function selectDocuments(data: ProjectData, documentIds?: string[]): Document[] {
  if (!documentIds) return orderedDocuments(data);
  return documentIds.map((id) => projectDocument(data, id));
}

export function documentVersion(document: Document): SourceVersion {
  return { source: "manuscript", id: document.id, revision: document.revision };
}

export function structureVersion(data: ProjectData): SourceVersion {
  return { source: "project-structure", id: data.project.id, revision: data.project.structureRevision };
}

export function structureFingerprint(data: ProjectData, documents: readonly Document[]): string {
  return `${data.project.structureRevision}:${documents.map((item) => `${item.id}:${item.revision}:${item.title}:${item.order}`).join("|")}`;
}

export function annotationVersion(data: ProjectData, projectId: string): SourceVersion {
  const signature = annotationSnapshotSignature(data.annotations.filter((item) => item.projectId === projectId));
  let revision = 2_166_136_261;
  for (let index = 0; index < signature.length; index += 1) {
    revision ^= signature.charCodeAt(index);
    revision = Math.imul(revision, 16_777_619);
  }
  return { source: "author-annotations", id: projectId, revision: revision >>> 0 };
}

export function annotationSnapshotSignature(annotations: ProjectData["annotations"]): string {
  return [...annotations]
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    .map((item) => JSON.stringify([item.id, item.documentId, item.kind, item.text, item.anchor, item.createdAt]))
    .join("\n");
}

export function chapterItem(document: Document, text: string, startChar: number) {
  return {
    documentId: document.id,
    title: document.title,
    order: document.order,
    revision: document.revision,
    text,
    startChar,
    endChar: startChar + [...text].length
  };
}

export function selectionAnchor(input: unknown, document: Document, text: string, selectedText: string): number | undefined {
  if (!selectedText || !input || typeof input !== "object") return undefined;
  const value = input as Record<string, unknown>;
  const nested = value.anchor && typeof value.anchor === "object" ? value.anchor as Record<string, unknown> : undefined;
  const documentId = stringValue(nested?.documentId) || stringValue(value.documentId);
  const revision = numberValue(nested?.revision) ?? numberValue(value.documentRevision);
  if (documentId && documentId !== document.id) throw new Error("选区锚点属于另一个文档");
  if (revision !== undefined && revision !== document.revision) throw new Error("选区锚点版本已过期");
  const explicitPosition = numberValue(value.selectionStart);
  const proseMirrorPosition = numberValue(nested?.from) ?? numberValue(value.from);
  const position = explicitPosition ?? (proseMirrorPosition === undefined
    ? undefined
    : proseMirrorPositionToUtf16Offset(document.content, proseMirrorPosition));
  if (position === undefined) return undefined;
  const occurrences: number[] = [];
  for (let offset = 0; offset <= text.length;) {
    const found = text.indexOf(selectedText, offset);
    if (found < 0) break;
    occurrences.push(found);
    offset = found + Math.max(1, selectedText.length);
  }
  if (occurrences.length === 0) {
    const parts = selectedText.trim().split(/\s+/).filter(Boolean).map(escapeRegExp);
    if (parts.length > 0) {
      const pattern = new RegExp(parts.join("\\s+"), "gu");
      for (const match of text.matchAll(pattern)) {
        if (match.index !== undefined) occurrences.push(match.index);
      }
    }
  }
  if (occurrences.length === 0) throw new Error("选区与当前文档不匹配");
  return occurrences.reduce((nearest, candidate) =>
    Math.abs(candidate - position) < Math.abs(nearest - position) ? candidate : nearest
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function manuscriptWindow(data: ProjectData, active: Document, selectionUtf16: number, budget: number) {
  const documents = orderedDocuments(data);
  const activeIndex = documents.findIndex((document) => document.id === active.id);
  const previous = activeIndex > 0 ? documents[activeIndex - 1] : undefined;
  const next = activeIndex + 1 < documents.length ? documents[activeIndex + 1] : undefined;
  const activeText = [...getDocumentText(active.content)];
  const previousText = previous ? [...getDocumentText(previous.content)] : [];
  const nextText = next ? [...getDocumentText(next.content)] : [];
  const sides = Number(Boolean(previous)) + Number(Boolean(next));
  const reserved = Math.min(5_000, sides ? Math.floor(budget / (sides + 1)) : 0);
  const activeQuota = Math.min(activeText.length, budget - sides * reserved);
  let previousQuota = previous ? Math.min(previousText.length, reserved) : 0;
  let nextQuota = next ? Math.min(nextText.length, reserved) : 0;
  let remaining = budget - activeQuota - previousQuota - nextQuota;
  while (remaining > 0 && ((previous && previousQuota < previousText.length) || (next && nextQuota < nextText.length))) {
    const previousRoom = previous ? previousText.length - previousQuota : 0;
    const nextRoom = next ? nextText.length - nextQuota : 0;
    const previousAdd = Math.min(previousRoom, Math.ceil(remaining / (previousRoom && nextRoom ? 2 : 1)));
    previousQuota += previousAdd;
    remaining -= previousAdd;
    const nextAdd = Math.min(nextRoom, remaining);
    nextQuota += nextAdd;
    remaining -= nextAdd;
  }
  const selectionCodePoint = utf16OffsetToCodePointOffset(activeText.join(""), selectionUtf16);
  const activeStart = Math.max(0, Math.min(activeText.length - activeQuota, selectionCodePoint - Math.floor(activeQuota / 2)));
  const fragments = [
    previous && fragment(previous, previousText, previousText.length - previousQuota, previousText.length),
    fragment(active, activeText, activeStart, activeStart + activeQuota),
    next && fragment(next, nextText, 0, nextQuota)
  ].filter((value): value is NonNullable<typeof value> => Boolean(value));
  return {
    activeDocumentId: active.id,
    selectionStart: selectionCodePoint,
    activePosition: activeIndex + 1,
    chaptersBefore: activeIndex,
    chaptersAfter: documents.length - activeIndex - 1,
    fragments
  };
}

function fragment(document: Document, characters: string[], start: number, end: number) {
  return {
    documentId: document.id,
    title: document.title,
    order: document.order,
    revision: document.revision,
    totalCharacters: characters.length,
    includedStart: start,
    includedEnd: end,
    complete: start === 0 && end === characters.length,
    text: characters.slice(start, end).join("")
  };
}

export function findMatches(document: Document, options: {
  query: string;
  before: number;
  after: number;
  offset: number;
  limit: number;
}) {
  const { query, before, after, offset, limit } = options;
  const items: Record<string, unknown>[] = [];
  let skipped = 0;
  if (!query) return { items, skipped, hasMore: false };
  const text = getDocumentText(document.content);
  const paragraphs = projectManuscriptParagraphs(document.content);
  const characters = [...text];
  const codePointOffsets = new Uint32Array(text.length + 1);
  let utf16Offset = 0;
  for (const [index, character] of characters.entries()) {
    codePointOffsets[utf16Offset] = index;
    utf16Offset += character.length;
  }
  codePointOffsets[text.length] = characters.length;
  let paragraphStart = 0;
  let paragraphEnd = 0;
  // Match against the original string: lowercasing can expand a Unicode
  // character (for example İ) and shift all subsequent source coordinates.
  for (const match of text.matchAll(new RegExp(escapeRegExp(query), "giu"))) {
    if (skipped < offset) { skipped += 1; continue; }
    if (items.length >= limit) return { items, skipped, hasMore: true };
    const index = match.index;
    const matchStart = codePointOffsets[index];
    const matchEnd = codePointOffsets[index + match[0].length];
    const start = Math.max(0, matchStart - before);
    const end = Math.min(characters.length, matchEnd + after);
    // Matches advance monotonically, so each paragraph boundary is visited once.
    while (paragraphStart < paragraphs.length && paragraphs[paragraphStart].endChar <= matchStart) paragraphStart += 1;
    paragraphEnd = Math.max(paragraphEnd, paragraphStart);
    while (paragraphEnd < paragraphs.length && paragraphs[paragraphEnd].startChar < matchEnd) paragraphEnd += 1;
    const overlapsParagraph = paragraphStart < paragraphEnd;
    items.push({
      documentId: document.id,
      title: document.title,
      revision: document.revision,
      matchStart,
      matchEnd,
      startParagraph: overlapsParagraph ? paragraphs[paragraphStart].number : null,
      endParagraph: overlapsParagraph ? paragraphs[paragraphEnd - 1].number : null,
      paragraphCount: paragraphs.length,
      excerptStart: start,
      excerptEnd: end,
      excerpt: characters.slice(start, end).join("")
    });
  }
  return { items, skipped, hasMore: false };
}

export function sliceCodePoints(text: string, start: number, end: number): string {
  return [...text].slice(start, end).join("");
}

export function estimateTokens(text: string): number {
  return Math.ceil([...text].length / 3);
}

export function stringField(input: unknown, key: string): string {
  if (!input || typeof input !== "object" || !(key in input)) return "";
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value : "";
}

export function makeCursor(cursor: Cursor): string {
  const payload: EncodedCursor = { ...cursor, digest: cursorDigest(cursor) };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function parseCursor(value: string | undefined, tool: string, projectId: string, fingerprint: string): Cursor | undefined {
  if (!value) return undefined;
  let encoded: EncodedCursor;
  try { encoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as EncodedCursor; }
  catch { throw new Error("游标无效"); }
  const { digest, ...cursor } = encoded;
  const expected = cursorDigest(cursor);
  if (typeof digest !== "string" || !safeDigestEqual(digest, expected)) throw new Error("游标完整性校验失败");
  if (cursor.version !== 1 || cursor.tool !== tool || cursor.projectId !== projectId || cursor.fingerprint !== fingerprint) {
    throw new Error("游标已过期或属于另一个查询");
  }
  if (!Number.isInteger(cursor.offset) || cursor.offset < 0) throw new Error("游标偏移量无效");
  return cursor;
}

function cursorDigest(cursor: Cursor): string {
  return createHmac("sha256", CURSOR_SECRET).update(JSON.stringify(cursor)).digest("base64url");
}

function safeDigestEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

export function invalid(code: string, message: string) {
  return { ok: false as const, code, message, retryableByModel: true };
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}
