import { z } from "zod";
import { getDocumentText, type Document } from "../../domain/document";
import { projectManuscriptParagraphs } from "../../domain/manuscript";
import { hobbesText, markAnnotationQuotes } from "./manuscript";
import { orderedDocuments, type ProjectData } from "../../domain/project";
import { countManuscriptWords } from "../../domain/wordCount";
import { defineSchema } from "../schema";
import type { SourceVersion, ToolContext, ToolDefinition } from "../types";
import {
  annotationSnapshotSignature,
  annotationVersion,
  chapterItem,
  documentVersion,
  estimateTokens,
  findMatches,
  invalid,
  makeCursor,
  parseCursor,
  projectDocument,
  readProject,
  safeRead,
  selectDocuments,
  structureFingerprint,
  structureVersion,
  type ProjectContextReader
} from "./data";

const DEFAULT_PAGE_SIZE = 100;
const CHARS_PER_TOKEN = 3;

const emptyInput = defineSchema("1", z.object({}).strict());
const chapterInput = defineSchema("2", z.object({
  documentId: z.string().min(1)
}).strict());
const rangeInput = defineSchema("2", z.object({
  documentId: z.string().min(1).optional(),
  startParagraph: z.number().int().positive(),
  endParagraph: z.number().int().positive()
}).strict());
const searchInput = defineSchema("2", z.object({
  query: z.string().min(1).max(5_000),
  relatedTerms:z.array(z.string().trim().min(2).max(40)).max(4).optional(),
  documentIds: z.array(z.string().min(1)).max(1_000).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().positive().max(1_000).optional(),
  contextBeforeChars: z.number().int().nonnegative().max(20_000).optional(),
  contextAfterChars: z.number().int().nonnegative().max(20_000).optional()
}).strict());
const annotationsInput = defineSchema("1", z.object({
  documentId: z.string().min(1).optional(),
  kinds: z.array(z.enum(["author-note", "author-intent"])).max(2).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().positive().max(1_000).optional()
}).strict());
const pageOutput = defineSchema("1", z.object({
  items: z.array(z.unknown()),
  nextCursor: z.string().optional(),
  complete: z.boolean(),
  truncated: z.boolean(),
  sourceVersions: z.array(z.object({ source: z.string(), id: z.string(), revision: z.number().int() }).strict()),
  estimatedTokens: z.number().int().nonnegative()
}).strict());

export function createProjectReadTools(reader: ProjectContextReader): ToolDefinition<unknown, unknown>[] {
  return [
    manuscriptStatsTool(reader),
    chapterStatsTool(reader),
    fullManuscriptTool(reader),
    chapterTool(reader),
    rangeTool(reader),
    searchTool(reader),
    annotationsTool(reader),
    storyInfoTool(reader)
  ] as ToolDefinition<unknown, unknown>[];
}

function manuscriptStatsTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("get_manuscript_stats", "读取项目与各章节的篇幅，以及作者批注数量。", emptyInput, async (_input, context) => {
    const data = readProject(reader, context.project);
    const documents = orderedDocuments(data);
    const annotations = data.annotations.filter((item) => item.projectId === context.project.projectId);
    const chapters = documents.map((document) => chapterStats(data, document));
    const project = {
      scope: "project",
      projectId: data.project.id,
      manuscriptMode: data.project.manuscriptMode,
      structureRevision: data.project.structureRevision,
      chapterCount: data.project.manuscriptMode === "chapters" ? chapters.length : 0,
      paragraphCount: chapters.reduce((total, chapter) => total + chapter.paragraphCount, 0),
      characterCount: chapters.reduce((total, chapter) => total + chapter.characterCount, 0),
      wordCount: chapters.reduce((total, chapter) => total + chapter.wordCount, 0),
      annotationCount: annotations.length,
      annotationCounts: countAnnotations(annotations),
      estimatedTokens: chapters.reduce((total, chapter) => total + Math.ceil(chapter.characterCount / CHARS_PER_TOKEN), 0)
    };
    return page(
      [project, ...chapters.map((chapter) => ({ scope: data.project.manuscriptMode === "chapters" ? "chapter" : "manuscript", ...chapter }))],
      undefined,
      [structureVersion(data), ...documents.map(documentVersion), annotationVersion(data, context.project.projectId)]
    );
  }, projectValidator(reader));
}

function countAnnotations(annotations: readonly ProjectData["annotations"][number][]): { authorNote: number; authorIntent: number } {
  return annotations.reduce((counts, annotation) => {
    if (annotation.kind === "author-note") counts.authorNote += 1;
    else counts.authorIntent += 1;
    return counts;
  }, { authorNote: 0, authorIntent: 0 });
}

function chapterStats(data: ProjectData, document: Document) {
  const text = getDocumentText(document.content);
  const annotations = data.annotations.filter((item) => item.projectId === data.project.id && item.documentId === document.id);
  return {
    documentId: document.id,
    title: document.title,
    order: document.order,
    revision: document.revision,
    ...chapterPosition(data, document),
    characterCount: [...text].length,
    wordCount: countManuscriptWords(text),
    paragraphCount: projectManuscriptParagraphs(document.content).length,
    annotationCount: annotations.length,
    annotationCounts: countAnnotations(annotations)
  };
}

function chapterPosition(data: ProjectData, document: Document) {
  const documents = orderedDocuments(data);
  return data.project.manuscriptMode === "chapters"
    ? { chapterNumber: documents.findIndex((item) => item.id === document.id) + 1, chapterCount: documents.length }
    : { manuscriptMode: "single" };
}

function chapterStatsTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("get_chapter_stats", "读取指定章节的标题、顺序、版本、字数、字符数、自然段总数和批注数量；仅用于章节模式。", chapterInput, async (raw, context) => {
    const input = chapterInput.parse(raw);
    const data = readProject(reader, context.project);
    const document = chapterDocument(data, input.documentId);
    return page([chapterStats(data, document)], undefined, [structureVersion(data), documentVersion(document), annotationVersion(data, data.project.id)]);
  }, chapterValidator(reader));
}

// Exact original boundaries survive schema validation without emitting offsets to the model.
// Scope is fixed by the invocation's reader. Include project and structure in
// addition to document revision in case a live reader reports a newer snapshot.
export const numberedParts = new WeakMap<object, { parts: string[]; keys: string[] }>();

function manuscriptItem(data: ProjectData, document: Document, startParagraph?: number, endParagraph?: number) {
  const all = projectManuscriptParagraphs(document.content);
  const paragraphs = startParagraph === undefined ? all : all.slice(startParagraph - 1, endParagraph);
  const manuscript = hobbesText(document);
  const startChar = startParagraph === undefined ? 0 : paragraphs[0].startChar;
  const endChar = startParagraph === undefined ? manuscript.length : paragraphs[paragraphs.length - 1].endChar;
  const parts: string[] = [];
  let offset = startChar;
  for (const paragraph of paragraphs) {
    parts.push(manuscript.slice(offset, paragraph.startChar), `〔第 ${paragraph.number} 段〕`, manuscript.slice(paragraph.startChar, paragraph.endChar));
    offset = paragraph.endChar;
  }
  parts.push(manuscript.slice(offset, endChar));
  const item = {
    ...chapterItem(document, parts.join(""), startChar),
    endChar,
    textFormat: "paragraph-numbered",
    ...chapterPosition(data, document),
    paragraphCount: all.length,
    startParagraph: paragraphs[0]?.number ?? null,
    endParagraph: paragraphs[paragraphs.length - 1]?.number ?? null,
    completeDocument: startParagraph === undefined
  };
  const scope = JSON.stringify([data.project.id, data.project.structureRevision, item.documentId, item.revision, item.textFormat]);
  const keys = paragraphs.map((paragraph, index) => scope + ":" + paragraph.number + ":" + parts[index * 3 + 2]);
  numberedParts.set(item, { parts, keys });
  return item;
}

function fullManuscriptTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_full_manuscript", "一次读取全部活动正文，按章节顺序返回完整文字和自然段编号；不截取、不分页。段号标记仅供定位，不属于正文；同一次互动使用同一份已保存快照。", emptyInput, async (_raw, context) => {
    const data = readProject(reader, context.project);
    const documents = orderedDocuments(data);
    return page(documents.map((document) => manuscriptItem(data, document)), undefined, [structureVersion(data), ...documents.map(documentVersion)]);
  }, projectValidator(reader));
}

function chapterTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_chapter", "一次读取指定章节的全部正文，附章节位置和自然段编号；仅用于章节模式，不截取、不分页；段号标记仅供定位，不属于正文。", chapterInput, async (raw, context) => {
    const input = chapterInput.parse(raw);
    const data = readProject(reader, context.project);
    const document = chapterDocument(data, input.documentId);
    return page([manuscriptItem(data, document)], undefined, [structureVersion(data), documentVersion(document)]);
  }, chapterValidator(reader));
}

function rangeDocument(data: ProjectData, documentId?: string): Document {
  if (documentId) return projectDocument(data, documentId);
  if (data.project.manuscriptMode === "chapters") throw new Error("章节模式请提供 documentId");
  return orderedDocuments(data)[0];
}

function assertParagraphRange(document: Document, start: number, end: number): void {
  const total = projectManuscriptParagraphs(document.content).length;
  if (start > end || end > total) throw new Error(`自然段范围无效；本篇共有 ${total} 段，起止段号从 1 开始且包含两端`);
}

function rangeTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_manuscript_range", "读取自然段范围，起止段号从 1 开始且包含两端。章节模式需章节标识，每章独立编号；单篇模式可省略。空段和标题不编号，引用及列表中的文字段落计入，段内硬换行不另起段；段号标记仅供定位，不属于正文。", rangeInput, async (raw, context) => {
    const input = rangeInput.parse(raw);
    const data = readProject(reader, context.project);
    const document = rangeDocument(data, input.documentId);
    assertParagraphRange(document, input.startParagraph, input.endParagraph);
    return page([manuscriptItem(data, document, input.startParagraph, input.endParagraph)], undefined, [structureVersion(data), documentVersion(document)]);
  }, async (raw, context) => {
    const input = rangeInput.parse(raw);
    const data = safeRead(reader, context.project);
    if (!data.ok) return data.error;
    let document: Document;
    try { document = rangeDocument(data.value, input.documentId); }
    catch (cause) { return invalid("document-not-in-project", cause instanceof Error ? cause.message : "文档不属于当前项目"); }
    try { assertParagraphRange(document, input.startParagraph, input.endParagraph); }
    catch (cause) { return invalid("invalid-range", cause instanceof Error ? cause.message : "正文范围无效"); }
    return { ok: true };
  });
}

function searchTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("search_manuscript", "query 逐字搜索正文，返回有界的前后文。可用 relatedTerms 补充同义说法或主题词，仅查本任务已读目录，不扩大原文范围。", searchInput, async (raw, context) => {
    const input = searchInput.parse(raw);
    const data = readProject(reader, context.project);
    const selected = selectDocuments(data, input.documentIds);
    const query = input.query.trim();
    const fingerprint = `${structureFingerprint(data, selected)}:${JSON.stringify({ query, ids: input.documentIds ?? [] })}`;
    const offset = parseCursor(input.cursor, "search_manuscript", context.project.projectId, fingerprint)?.offset ?? 0;
    const before = input.contextBeforeChars ?? 300;
    const after = input.contextAfterChars ?? 300;
    const limit = input.limit ?? DEFAULT_PAGE_SIZE;
    const items: Record<string, unknown>[] = [];
    let remainingOffset = offset;
    let complete = true;
    for (const document of selected) {
      const result = findMatches(document, { query, before, after, offset: remainingOffset, limit: limit - items.length });
      remainingOffset -= result.skipped;
      if (result.items.length > 0) {
        const position = chapterPosition(data, document);
        items.push(...result.items.map((match) => ({ ...match, ...position })));
      }
      if (result.hasMore) { complete = false; break; }
    }
    const nextOffset = offset + items.length;
    return page(items, complete ? undefined : makeCursor({
      version: 1, tool: "search_manuscript", projectId: context.project.projectId, fingerprint, offset: nextOffset, query
    }), [structureVersion(data), ...selected.map(documentVersion)], !complete);
  }, async (raw, context) => {
    const input = searchInput.parse(raw);
    const data = safeRead(reader, context.project);
    if (!data.ok) return data.error;
    let selected: Document[];
    try { selected = selectDocuments(data.value, input.documentIds); }
    catch { return invalid("document-not-in-project", "请求的文档中有不属于当前项目的文档"); }
    const fingerprint = `${structureFingerprint(data.value, selected)}:${JSON.stringify({ query: input.query.trim(), ids: input.documentIds ?? [] })}`;
    try { parseCursor(input.cursor, "search_manuscript", context.project.projectId, fingerprint); }
    catch (cause) { return invalid("stale-cursor", cause instanceof Error ? cause.message : "游标无效"); }
    return { ok: true };
  });
}

function annotationsTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_annotations", "读取作者笔记和已确认的作者意图。", annotationsInput, async (raw, context) => {
    const input = annotationsInput.parse(raw);
    const data = readProject(reader, context.project);
    if (input.documentId) projectDocument(data, input.documentId);
    const documents = input.documentId ? [projectDocument(data, input.documentId)] : orderedDocuments(data);
    const projectAnnotations = data.annotations.filter((item) => item.projectId === context.project.projectId);
    const annotationSignature = annotationSnapshotSignature(projectAnnotations);
    const fingerprint = `${structureFingerprint(data, documents)}:${annotationSignature}:${JSON.stringify(input.kinds ?? [])}`;
    const offset = parseCursor(input.cursor, "read_annotations", context.project.projectId, fingerprint)?.offset ?? 0;
    const filtered = projectAnnotations.filter((item) =>
      (!input.documentId || item.documentId === input.documentId) && (!input.kinds || input.kinds.includes(item.kind))
    );
    const limit = input.limit ?? DEFAULT_PAGE_SIZE;
    const items = markAnnotationQuotes(filtered.slice(offset, offset + limit), documents);
    const nextOffset = offset + items.length;
    const complete = nextOffset >= filtered.length;
    return page(items, complete ? undefined : makeCursor({
      version: 1, tool: "read_annotations", projectId: context.project.projectId, fingerprint, offset: nextOffset
    }), [...documents.map(documentVersion), annotationVersion(data, context.project.projectId)], !complete);
  }, async (raw, context) => {
    const input = annotationsInput.parse(raw);
    const data = safeRead(reader, context.project);
    if (!data.ok) return data.error;
    let documents: Document[];
    try { documents = input.documentId ? [projectDocument(data.value, input.documentId)] : orderedDocuments(data.value); }
    catch { return invalid("document-not-in-project", "文档不属于当前项目"); }
    const annotationSignature = annotationSnapshotSignature(
      data.value.annotations.filter((item) => item.projectId === context.project.projectId)
    );
    try { parseCursor(input.cursor, "read_annotations", context.project.projectId, `${structureFingerprint(data.value, documents)}:${annotationSignature}:${JSON.stringify(input.kinds ?? [])}`); }
    catch (cause) { return invalid("stale-cursor", cause instanceof Error ? cause.message : "游标无效"); }
    return { ok: true };
  });
}

function storyInfoTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_story_info", "读取作者拥有的小说标题和整体故事说明。", emptyInput, async (_raw, context) => {
    const storyInfo = readProject(reader, context.project).storyInfo;
    return page(
      [{ title: storyInfo.title, description: storyInfo.description }],
      undefined,
      [{ source: "story-info", id: context.project.projectId, revision: storyInfo.revision }]
    );
  }, projectValidator(reader));
}

function readTool(
  name: string,
  description: string,
  input: ReturnType<typeof defineSchema<unknown>>,
  run: (input: unknown, context: ToolContext) => Promise<unknown>,
  validate?: ToolDefinition<unknown, unknown>["validate"]
): ToolDefinition<unknown, unknown> {
  return {
    name,
    version: "2",
    description,
    input,
    output: pageOutput,
    access: name === "read_annotations" ? ["author-annotations:read"]
      : name === "read_story_info" ? ["story-info:read"]
          : ["manuscript:read"],
    effect: "none",
    authority: "observe",
    approval: "never",
    parallelSafety: "parallel-safe",
    idempotency: "idempotent",
    repeatability: name === "search_manuscript" || name === "read_annotations" ? "cursor-repeatable" : "repeatable",
    evidenceAuthority: () => name === "read_annotations"
      ? "author-annotation"
      : name === "read_story_info"
        ? "author-story-info"
        : "manuscript",
    activity: {
      key: name === "search_manuscript" ? "manuscript.search"
        : name === "read_annotations" ? "author-annotations.read"
          : name === "read_story_info" ? "story-info.read"
              : name.includes("stats") ? "manuscript.stats"
                : "manuscript.read",
      resourceType: name
    },
    validate,
    run
  };
}

function page(items: unknown[], nextCursor: string | undefined, sourceVersions: SourceVersion[], truncated = false) {
  return {
    items,
    ...(nextCursor ? { nextCursor } : {}),
    complete: !nextCursor,
    truncated,
    sourceVersions,
    estimatedTokens: estimateTokens(JSON.stringify(items))
  };
}

function projectValidator(reader: ProjectContextReader): ToolDefinition<unknown, unknown>["validate"] {
  return async (_raw, context) => {
    const data = safeRead(reader, context.project);
    return data.ok ? { ok: true } : data.error;
  };
}

function chapterDocument(data: ProjectData, documentId: string): Document {
  if (data.project.manuscriptMode !== "chapters") throw new Error("单篇模式请使用全文读取或自然段范围读取");
  return projectDocument(data, documentId);
}

function chapterValidator(reader: ProjectContextReader): ToolDefinition<unknown, unknown>["validate"] {
  return async (raw, context) => {
    const input = chapterInput.parse(raw);
    const data = safeRead(reader, context.project);
    if (!data.ok) return data.error;
    if (data.value.project.manuscriptMode !== "chapters") return invalid("chapter-mode-required", "单篇模式请使用全文读取或自然段范围读取");
    try { projectDocument(data.value, input.documentId); }
    catch { return invalid("document-not-in-project", "文档不属于当前项目"); }
    return { ok: true };
  };
}
