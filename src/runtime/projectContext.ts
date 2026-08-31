import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getDocumentText, type Document } from "../domain/document";
import { projectManuscript, proseMirrorPositionToUtf16Offset, utf16OffsetToCodePointOffset } from "../domain/manuscript";
import type { ProjectData } from "../domain/project";
import { countManuscriptWords } from "../domain/wordCount";
import type { Store } from "../storage/Store";
import { defineSchema } from "./schema";
import type {
  ContextContribution,
  ContextContributor,
  ProjectContext,
  SourceVersion,
  ToolContext,
  ToolDefinition
} from "./types";

const DEFAULT_TARGET_CHARS = 12_000;
const MAX_TARGET_CHARS = 1_000_000;
const DEFAULT_PAGE_SIZE = 25;
const CURSOR_SECRET = randomBytes(32);
const CHARS_PER_TOKEN = 3;

export const PROJECT_CONTEXT_CONTRIBUTOR_IDS = {
  focus: "FocusManuscriptContext",
  nearby: "GenerousNearbyManuscriptContext",
  authorInput: "CurrentAuthorInputContext",
  annotations: "AuthorAnnotationsContext",
  memory: "ProjectMemoryContext",
  storyInfo: "StoryInfoContext"
} as const;

type Cursor = {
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

export function createProjectContextContributors(reader: ProjectContextReader): ContextContributor[] {
  return [
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus, async (input, project) => {
      const data = readProject(reader, project);
      const document = currentDocument(data, project);
      const selectedText = stringField(input, "selectedText");
      if (!selectedText) return [];
      return [manuscriptContribution("focus-manuscript", selectedText, document)];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby, async (input, project) => {
      const data = readProject(reader, project);
      const document = currentDocument(data, project);
      const selectedText = stringField(input, "selectedText");
      const supplied = stringField(input, "nearbyText");
      const text = getDocumentText(document.content);
      const anchor = selectionAnchor(input, document, text, selectedText);
      if (supplied) return [manuscriptContribution("nearby-manuscript", supplied, document)];
      if (anchor === undefined) return [];
      const window = manuscriptWindow(data, document, anchor, 50_000);
      return [{
        kind: "nearby-manuscript",
        content: window,
        authority: "manuscript",
        sourceVersions: [
          { source: "project-structure", id: data.project.id, revision: data.project.structureRevision },
          ...window.fragments.map((fragment) => ({ source: "manuscript", id: fragment.documentId, revision: fragment.revision }))
        ]
      }];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.authorInput, async (input) => {
      const content = Object.fromEntries(
        ["difficulty", "authorAnswer"].flatMap((key) => {
          const value = stringField(input, key);
          return value ? [[key, value] as const] : [];
        })
      );
      return Object.keys(content).length === 0
        ? []
        : [{ kind: "current-author-input", content, authority: "current-author" }];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations, async (_input, project) => {
      const data = readProject(reader, project);
      const document = currentDocument(data, project);
      const items = data.annotations
        .filter((item) => item.projectId === project.projectId && item.documentId === document.id)
        .map((item) => ({ id: item.id, kind: item.kind, text: item.text, anchor: item.anchor }));
      if (items.length === 0) return [];
      return [{
        kind: "author-annotations",
        content: items,
        authority: "author-annotation",
        sourceVersions: [documentVersion(document), annotationVersion(data, project.projectId)]
      }];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.memory, async (_input, project) => {
      const data = readProject(reader, project);
      const items = data.memory.items.filter((item) => item.projectId === project.projectId);
      if (items.length === 0) return [];
      return [{
        kind: "project-memory",
        content: { generation: data.memory.generation, items },
        authority: "project-memory",
        sourceVersions: [{ source: "project-memory", id: project.projectId, revision: data.memory.generation }]
      }];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.storyInfo, async (_input, project) => {
      const data = readProject(reader, project);
      if (!data.storyInfo.title && !data.storyInfo.description) return [];
      return [{
        kind: "story-info",
        content: { title: data.storyInfo.title, description: data.storyInfo.description },
        authority: "author-story-info",
        sourceVersions: [{ source: "story-info", id: project.projectId, revision: data.storyInfo.revision }]
      }];
    })
  ];
}

export function createProjectReadTools(reader: ProjectContextReader): ToolDefinition<unknown, unknown>[] {
  return [
    manuscriptStatsTool(reader),
    fullManuscriptTool(reader),
    chapterTool(reader),
    rangeTool(reader),
    searchTool(reader),
    annotationsTool(reader),
    projectMemoryTool(reader),
    storyInfoTool(reader)
  ] as ToolDefinition<unknown, unknown>[];
}

const emptyInput = defineSchema("1", z.object({}).strict());
const targetInput = defineSchema("1", z.object({
  targetChars: z.number().int().positive().max(MAX_TARGET_CHARS).optional(),
  cursor: z.string().min(1).optional()
}).strict());
const chapterInput = defineSchema("1", z.object({
  documentId: z.string().min(1),
  targetChars: z.number().int().positive().max(MAX_TARGET_CHARS).optional(),
  cursor: z.string().min(1).optional()
}).strict());
const rangeInput = defineSchema("1", z.object({
  documentId: z.string().min(1),
  startBlockId: z.string().min(1).optional(),
  endBlockId: z.string().min(1).optional(),
  cursor: z.string().min(1).optional(),
  targetChars: z.number().int().positive().max(MAX_TARGET_CHARS).optional()
}).strict());
const searchInput = defineSchema("1", z.object({
  query: z.string().min(1).max(500),
  documentIds: z.array(z.string().min(1)).max(100).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().positive().max(100).optional(),
  contextBeforeChars: z.number().int().nonnegative().max(5_000).optional(),
  contextAfterChars: z.number().int().nonnegative().max(5_000).optional()
}).strict());
const annotationsInput = defineSchema("1", z.object({
  documentId: z.string().min(1).optional(),
  kinds: z.array(z.enum(["author-note", "author-intent"])).max(2).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().positive().max(100).optional()
}).strict());
const memoryInput = defineSchema("1", z.object({
  query: z.string().max(500).optional(),
  kinds: z.array(z.enum(["intent", "constraint", "open-question"])).max(3).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().positive().max(100).optional()
}).strict());
const pageOutput = defineSchema("1", z.object({
  items: z.array(z.unknown()),
  nextCursor: z.string().optional(),
  complete: z.boolean(),
  truncated: z.boolean(),
  sourceVersions: z.array(z.object({ source: z.string(), id: z.string(), revision: z.number().int() }).strict()),
  estimatedTokens: z.number().int().nonnegative()
}).strict());

function manuscriptStatsTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("get_manuscript_stats", "Get project and chapter size plus author-annotation counts.", emptyInput, async (_input, context) => {
    const data = readProject(reader, context.project);
    const documents = orderedDocuments(data);
    const annotations = data.annotations.filter((item) => item.projectId === context.project.projectId);
    const chapters = documents.map((document) => {
      const text = getDocumentText(document.content);
      const chapterAnnotations = annotations.filter((item) => item.documentId === document.id);
      return {
        documentId: document.id,
        title: document.title,
        order: document.order,
        revision: document.revision,
        characterCount: [...text].length,
        wordCount: countManuscriptWords(text),
        annotationCount: chapterAnnotations.length,
        annotationCounts: countAnnotations(chapterAnnotations)
      };
    });
    const project = {
      scope: "project",
      projectId: data.project.id,
      chapterCount: chapters.length,
      characterCount: chapters.reduce((total, chapter) => total + chapter.characterCount, 0),
      wordCount: chapters.reduce((total, chapter) => total + chapter.wordCount, 0),
      annotationCount: annotations.length,
      annotationCounts: countAnnotations(annotations),
      estimatedTokens: chapters.reduce((total, chapter) => total + Math.ceil(chapter.characterCount / CHARS_PER_TOKEN), 0)
    };
    return page(
      [project, ...chapters.map((chapter) => ({ scope: "chapter", ...chapter }))],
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

function fullManuscriptTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_full_manuscript", "Read the current project's manuscript in chapter order.", targetInput, async (raw, context) => {
    const input = targetInput.parse(raw);
    const data = readProject(reader, context.project);
    const documents = orderedDocuments(data);
    const fingerprint = structureFingerprint(data, documents);
    const cursor = parseCursor(input.cursor, "read_full_manuscript", context.project.projectId, fingerprint);
    let documentIndex = cursor?.documentIndex ?? 0;
    let offset = cursor?.offset ?? 0;
    let remaining = input.targetChars ?? MAX_TARGET_CHARS;
    const items: unknown[] = [];
    while (documentIndex < documents.length && remaining > 0) {
      const document = documents[documentIndex];
      const text = getDocumentText(document.content);
      const excerpt = sliceCodePoints(text, offset, offset + remaining);
      items.push(chapterItem(document, excerpt, offset));
      const excerptLength = [...excerpt].length;
      remaining -= excerptLength;
      offset += excerptLength;
      if (offset >= [...text].length) {
        documentIndex += 1;
        offset = 0;
      }
    }
    const complete = documentIndex >= documents.length;
    return page(items, complete ? undefined : makeCursor({
      version: 1, tool: "read_full_manuscript", projectId: context.project.projectId,
      fingerprint, documentIndex, offset
    }), [structureVersion(data), ...documents.map(documentVersion)], !complete);
  }, cursorValidator(reader, "read_full_manuscript", (data) => structureFingerprint(data, orderedDocuments(data))));
}

function chapterTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_chapter", "Read a chapter or continue a large chapter read.", chapterInput, async (raw, context) => {
    const input = chapterInput.parse(raw);
    const data = readProject(reader, context.project);
    const document = projectDocument(data, input.documentId);
    const fingerprint = `${data.project.structureRevision}:${document.id}:${document.revision}:${document.title}:${document.order}`;
    const offset = parseCursor(input.cursor, "read_chapter", context.project.projectId, fingerprint)?.offset ?? 0;
    const text = getDocumentText(document.content);
    const excerpt = sliceCodePoints(text, offset, offset + (input.targetChars ?? DEFAULT_TARGET_CHARS));
    const end = offset + [...excerpt].length;
    const complete = end >= [...text].length;
    return page([chapterItem(document, excerpt, offset)], complete ? undefined : makeCursor({
      version: 1, tool: "read_chapter", projectId: context.project.projectId, fingerprint, offset: end
    }), [structureVersion(data), documentVersion(document)], !complete);
  }, documentCursorValidator(reader, "read_chapter", chapterInput));
}

function rangeTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_manuscript_range", "Read a block-bounded range from a project chapter.", rangeInput, async (raw, context) => {
    const input = rangeInput.parse(raw);
    const data = readProject(reader, context.project);
    const document = projectDocument(data, input.documentId);
    const blocks = documentBlocks(document);
    const start = blockIndex(input.startBlockId, 0, blocks.length);
    const end = blockIndex(input.endBlockId, Math.max(0, blocks.length - 1), blocks.length);
    if (start > end) throw new Error("Invalid manuscript range");
    const manuscriptText = getDocumentText(document.content);
    const rangeStart = blocks[start]?.startChar ?? 0;
    const rangeEnd = blocks[end]?.endChar ?? rangeStart;
    const rangeText = sliceCodePoints(manuscriptText, rangeStart, rangeEnd);
    const fingerprint = `${data.project.structureRevision}:${document.id}:${document.revision}:${document.title}:${document.order}:${start}:${end}`;
    const offset = parseCursor(input.cursor, "read_manuscript_range", context.project.projectId, fingerprint)?.offset ?? 0;
    const excerpt = sliceCodePoints(rangeText, offset, offset + (input.targetChars ?? DEFAULT_TARGET_CHARS));
    const nextOffset = offset + [...excerpt].length;
    const complete = nextOffset >= [...rangeText].length;
    return page([{
      ...chapterItem(document, excerpt, rangeStart + offset),
      startBlockId: `block-${start}`,
      endBlockId: `block-${end}`
    }], complete ? undefined : makeCursor({
      version: 1, tool: "read_manuscript_range", projectId: context.project.projectId, fingerprint, offset: nextOffset
    }), [structureVersion(data), documentVersion(document)], !complete);
  }, async (raw, context) => {
    const input = rangeInput.parse(raw);
    const data = safeRead(reader, context.project);
    if (!data.ok) return data.error;
    const document = data.value.documents.find((item) => item.id === input.documentId && item.projectId === context.project.projectId);
    if (!document) return invalid("document-not-in-project", "Document is not in the current project");
    const blocks = documentBlocks(document);
    let start: number;
    let end: number;
    try {
      start = blockIndex(input.startBlockId, 0, blocks.length);
      end = blockIndex(input.endBlockId, Math.max(0, blocks.length - 1), blocks.length);
    } catch (cause) { return invalid("invalid-range", cause instanceof Error ? cause.message : "Range is invalid"); }
    if (start > end) return invalid("invalid-range", "Range start must not follow range end");
    try { parseCursor(input.cursor, "read_manuscript_range", context.project.projectId, `${data.value.project.structureRevision}:${document.id}:${document.revision}:${document.title}:${document.order}:${start}:${end}`); }
    catch (cause) {
      return invalid("stale-cursor", cause instanceof Error ? cause.message : "Cursor is invalid");
    }
    return { ok: true };
  });
}

function searchTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("search_manuscript", "Search manuscript text with bounded surrounding context.", searchInput, async (raw, context) => {
    const input = searchInput.parse(raw);
    const data = readProject(reader, context.project);
    const selected = selectDocuments(data, input.documentIds);
    const query = input.query.trim();
    const fingerprint = `${structureFingerprint(data, selected)}:${JSON.stringify({ query, ids: input.documentIds ?? [] })}`;
    const offset = parseCursor(input.cursor, "search_manuscript", context.project.projectId, fingerprint)?.offset ?? 0;
    const before = input.contextBeforeChars ?? 300;
    const after = input.contextAfterChars ?? 300;
    const matches = selected.flatMap((document) => findMatches(document, query, before, after));
    const limit = input.limit ?? DEFAULT_PAGE_SIZE;
    const items = matches.slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    const complete = nextOffset >= matches.length;
    return page(items, complete ? undefined : makeCursor({
      version: 1, tool: "search_manuscript", projectId: context.project.projectId, fingerprint, offset: nextOffset, query
    }), [structureVersion(data), ...selected.map(documentVersion)], !complete);
  }, async (raw, context) => {
    const input = searchInput.parse(raw);
    const data = safeRead(reader, context.project);
    if (!data.ok) return data.error;
    let selected: Document[];
    try { selected = selectDocuments(data.value, input.documentIds); }
    catch { return invalid("document-not-in-project", "A requested document is not in the current project"); }
    const fingerprint = `${structureFingerprint(data.value, selected)}:${JSON.stringify({ query: input.query.trim(), ids: input.documentIds ?? [] })}`;
    try { parseCursor(input.cursor, "search_manuscript", context.project.projectId, fingerprint); }
    catch (cause) { return invalid("stale-cursor", cause instanceof Error ? cause.message : "Cursor is invalid"); }
    return { ok: true };
  });
}

function annotationsTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_annotations", "Read author notes and confirmed author intents.", annotationsInput, async (raw, context) => {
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
    const items = filtered.slice(offset, offset + limit);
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
    catch { return invalid("document-not-in-project", "Document is not in the current project"); }
    const annotationSignature = annotationSnapshotSignature(
      data.value.annotations.filter((item) => item.projectId === context.project.projectId)
    );
    try { parseCursor(input.cursor, "read_annotations", context.project.projectId, `${structureFingerprint(data.value, documents)}:${annotationSignature}:${JSON.stringify(input.kinds ?? [])}`); }
    catch (cause) { return invalid("stale-cursor", cause instanceof Error ? cause.message : "Cursor is invalid"); }
    return { ok: true };
  });
}

function projectMemoryTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_project_memory", "Read revisable project memory with its generation.", memoryInput, async (raw, context) => {
    const input = memoryInput.parse(raw);
    const data = readProject(reader, context.project);
    const normalizedQuery = input.query?.trim().toLocaleLowerCase() ?? "";
    const fingerprint = `${data.memory.generation}:${normalizedQuery}:${JSON.stringify(input.kinds ?? [])}`;
    const offset = parseCursor(input.cursor, "read_project_memory", context.project.projectId, fingerprint)?.offset ?? 0;
    const filtered = data.memory.items.filter((item) =>
      item.projectId === context.project.projectId &&
      (!input.kinds || input.kinds.includes(item.kind)) &&
      (!normalizedQuery || `${item.topicKey}\n${item.statement}`.toLocaleLowerCase().includes(normalizedQuery))
    );
    const limit = input.limit ?? DEFAULT_PAGE_SIZE;
    const items = filtered.slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    const complete = nextOffset >= filtered.length;
    return page(items, complete ? undefined : makeCursor({
      version: 1, tool: "read_project_memory", projectId: context.project.projectId, fingerprint, offset: nextOffset
    }), [{ source: "project-memory", id: context.project.projectId, revision: data.memory.generation }], !complete);
  }, cursorValidator(reader, "read_project_memory", (data, raw) => {
    const input = memoryInput.parse(raw);
    return `${data.memory.generation}:${input.query?.trim().toLocaleLowerCase() ?? ""}:${JSON.stringify(input.kinds ?? [])}`;
  }));
}

function storyInfoTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_story_info", "Read the author-owned novel title and overall story description.", emptyInput, async (_raw, context) => {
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
    version: "1",
    description,
    input,
    output: pageOutput,
    access: name === "read_annotations" ? ["author-annotations:read"]
      : name === "read_project_memory" ? ["project-memory:read"]
        : name === "read_story_info" ? ["story-info:read"]
        : ["manuscript:read"],
    effect: "none",
    authority: "observe",
    approval: "never",
    parallelSafety: "parallel-safe",
    idempotency: "idempotent",
    repeatability: name.includes("stats") ? "repeatable" : "cursor-repeatable",
    activity: {
      key: name === "search_manuscript" ? "manuscript.search"
        : name === "read_annotations" ? "author-annotations.read"
          : name === "read_project_memory" ? "project-memory.read"
            : name === "read_story_info" ? "story-info.read"
            : name === "get_manuscript_stats" ? "manuscript.stats"
              : "manuscript.read",
      resourceType: name
    },
    validate,
    run
  };
}

function contributor(id: string, contribute: ContextContributor["contribute"]): ContextContributor {
  const key = id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus ? "manuscript.focus"
    : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby ? "manuscript.nearby"
      : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.authorInput ? "author-input.current"
        : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations ? "author-annotations.read"
          : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.storyInfo ? "story-info.read"
            : "project-memory.read";
  return { id, version: "1", activity: { key }, contribute };
}

function readProject(reader: ProjectContextReader, project: ProjectContext): ProjectData {
  const data = project.snapshot ? structuredClone(project.snapshot) : reader.read(project.projectId);
  if (data.project.id !== project.projectId) throw new Error("Project snapshot belongs to a different project");
  currentDocument(data, project);
  return data;
}

function safeRead(reader: ProjectContextReader, project: ProjectContext) {
  try { return { ok: true as const, value: readProject(reader, project) }; }
  catch (cause) { return { ok: false as const, error: invalid("stale-project-context", cause instanceof Error ? cause.message : "Project context is invalid") }; }
}

function currentDocument(data: ProjectData, project: ProjectContext): Document {
  const document = data.documents.find((item) => item.id === project.currentDocumentId && item.projectId === project.projectId);
  if (!document) throw new Error("Current document is not in the current project");
  if (document.revision !== project.currentDocumentRevision) throw new Error("Current document revision is stale");
  return document;
}

function projectDocument(data: ProjectData, documentId: string): Document {
  const document = data.documents.find((item) => item.id === documentId && item.projectId === data.project.id);
  if (!document) throw new Error("Document is not in the current project");
  return document;
}

function orderedDocuments(data: ProjectData): Document[] {
  return [...data.documents].filter((item) => item.projectId === data.project.id).sort((left, right) => left.order - right.order);
}

function selectDocuments(data: ProjectData, documentIds?: string[]): Document[] {
  if (!documentIds) return orderedDocuments(data);
  return documentIds.map((id) => projectDocument(data, id));
}

function manuscriptContribution(kind: string, text: string, document: Document): ContextContribution {
  return {
    kind,
    content: { documentId: document.id, title: document.title, text },
    authority: "manuscript",
    sourceVersions: [documentVersion(document)]
  };
}

function documentVersion(document: Document): SourceVersion {
  return { source: "manuscript", id: document.id, revision: document.revision };
}

function structureVersion(data: ProjectData): SourceVersion {
  return { source: "project-structure", id: data.project.id, revision: data.project.structureRevision };
}

function documentFingerprint(documents: readonly Document[]): string {
  return documents.map((item) => `${item.id}:${item.revision}:${item.title}:${item.order}`).join("|");
}

function structureFingerprint(data: ProjectData, documents: readonly Document[]): string {
  return `${data.project.structureRevision}:${documentFingerprint(documents)}`;
}

function chapterItem(document: Document, text: string, startChar: number) {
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

function selectionAnchor(input: unknown, document: Document, text: string, selectedText: string): number | undefined {
  if (!selectedText || !input || typeof input !== "object") return undefined;
  const value = input as Record<string, unknown>;
  const nested = value.anchor && typeof value.anchor === "object" ? value.anchor as Record<string, unknown> : undefined;
  const documentId = stringValue(nested?.documentId) || stringValue(value.documentId);
  const revision = numberValue(nested?.revision) ?? numberValue(value.documentRevision);
  if (documentId && documentId !== document.id) throw new Error("Selection anchor belongs to a different document");
  if (revision !== undefined && revision !== document.revision) throw new Error("Selection anchor revision is stale");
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
  if (occurrences.length === 0) throw new Error("Selection does not match the current document");
  return occurrences.reduce((nearest, candidate) =>
    Math.abs(candidate - position) < Math.abs(nearest - position) ? candidate : nearest
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function manuscriptWindow(data: ProjectData, active: Document, selectionUtf16: number, budget: number) {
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

function annotationVersion(data: ProjectData, projectId: string): SourceVersion {
  const signature = annotationSnapshotSignature(data.annotations.filter((item) => item.projectId === projectId));
  let revision = 2_166_136_261;
  for (let index = 0; index < signature.length; index += 1) {
    revision ^= signature.charCodeAt(index);
    revision = Math.imul(revision, 16_777_619);
  }
  return { source: "author-annotations", id: projectId, revision: revision >>> 0 };
}

function annotationSnapshotSignature(annotations: ProjectData["annotations"]): string {
  return [...annotations]
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    .map((item) => JSON.stringify([item.id, item.documentId, item.kind, item.text, item.anchor, item.createdAt]))
    .join("\n");
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function documentBlocks(document: Document): { id: string; text: string; startChar: number; endChar: number }[] {
  return projectManuscript(document.content).blocks.map((block) => ({
    id: block.id,
    text: block.text,
    startChar: block.startCodePoint,
    endChar: block.endCodePoint
  }));
}

function blockIndex(value: string | undefined, fallback: number, length: number): number {
  if (!value) return fallback;
  const match = /^block-(\d+)$/.exec(value);
  const index = match ? Number(match[1]) : -1;
  if (!Number.isInteger(index) || index < 0 || index >= length) throw new Error(`Unknown block ID: ${value}`);
  return index;
}

function findMatches(document: Document, query: string, before: number, after: number) {
  const text = getDocumentText(document.content);
  const lowered = text.toLocaleLowerCase();
  const needle = query.toLocaleLowerCase();
  const results: unknown[] = [];
  let offset = 0;
  while (needle && offset <= lowered.length) {
    const index = lowered.indexOf(needle, offset);
    if (index < 0) break;
    const matchStart = utf16OffsetToCodePointOffset(text, index);
    const matchEnd = utf16OffsetToCodePointOffset(text, index + query.length);
    const start = Math.max(0, matchStart - before);
    const end = Math.min([...text].length, matchEnd + after);
    results.push({
      documentId: document.id,
      title: document.title,
      revision: document.revision,
      matchStart,
      matchEnd,
      excerptStart: start,
      excerptEnd: end,
      excerpt: sliceCodePoints(text, start, end)
    });
    offset = index + Math.max(1, needle.length);
  }
  return results;
}

function sliceCodePoints(text: string, start: number, end: number): string {
  return [...text].slice(start, end).join("");
}

function estimateTokens(text: string): number {
  return Math.ceil([...text].length / 3);
}

function stringField(input: unknown, key: string): string {
  if (!input || typeof input !== "object" || !(key in input)) return "";
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value : "";
}

function makeCursor(cursor: Cursor): string {
  const payload: EncodedCursor = { ...cursor, digest: cursorDigest(cursor) };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function parseCursor(value: string | undefined, tool: string, projectId: string, fingerprint: string): Cursor | undefined {
  if (!value) return undefined;
  let encoded: EncodedCursor;
  try { encoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as EncodedCursor; }
  catch { throw new Error("Cursor is invalid"); }
  const { digest, ...cursor } = encoded;
  const expected = cursorDigest(cursor);
  if (typeof digest !== "string" || !safeDigestEqual(digest, expected)) throw new Error("Cursor integrity check failed");
  if (cursor.version !== 1 || cursor.tool !== tool || cursor.projectId !== projectId || cursor.fingerprint !== fingerprint) {
    throw new Error("Cursor is stale or belongs to a different query");
  }
  if (!Number.isInteger(cursor.offset) || cursor.offset < 0) throw new Error("Cursor offset is invalid");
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

function cursorValidator(
  reader: ProjectContextReader,
  tool: string,
  fingerprint: (data: ProjectData, raw: unknown) => string
): ToolDefinition<unknown, unknown>["validate"] {
  return async (raw, context) => {
    const data = safeRead(reader, context.project);
    if (!data.ok) return data.error;
    const cursor = raw && typeof raw === "object" && "cursor" in raw ? (raw as { cursor?: unknown }).cursor : undefined;
    try { parseCursor(typeof cursor === "string" ? cursor : undefined, tool, context.project.projectId, fingerprint(data.value, raw)); }
    catch (cause) { return invalid("stale-cursor", cause instanceof Error ? cause.message : "Cursor is invalid"); }
    return { ok: true };
  };
}

function projectValidator(reader: ProjectContextReader): ToolDefinition<unknown, unknown>["validate"] {
  return async (_raw, context) => {
    const data = safeRead(reader, context.project);
    return data.ok ? { ok: true } : data.error;
  };
}

function documentCursorValidator(
  reader: ProjectContextReader,
  tool: string,
  schema: typeof chapterInput
): ToolDefinition<unknown, unknown>["validate"] {
  return async (raw, context) => {
    const input = schema.parse(raw);
    const data = safeRead(reader, context.project);
    if (!data.ok) return data.error;
    const document = data.value.documents.find((item) => item.id === input.documentId && item.projectId === context.project.projectId);
    if (!document) return invalid("document-not-in-project", "Document is not in the current project");
    try { parseCursor(input.cursor, tool, context.project.projectId, `${data.value.project.structureRevision}:${document.id}:${document.revision}:${document.title}:${document.order}`); }
    catch (cause) { return invalid("stale-cursor", cause instanceof Error ? cause.message : "Cursor is invalid"); }
    return { ok: true };
  };
}

function invalid(code: string, message: string) {
  return { ok: false as const, code, message, retryableByModel: true };
}
