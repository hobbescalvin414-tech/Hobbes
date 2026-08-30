import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getDocumentText, type Document } from "../domain/document";
import type { ProjectData } from "../domain/project";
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
const NEARBY_CONTEXT_SHARE = 0.5;

export const PROJECT_CONTEXT_CONTRIBUTOR_IDS = {
  focus: "FocusManuscriptContext",
  nearby: "GenerousNearbyManuscriptContext",
  authorInput: "CurrentAuthorInputContext",
  annotations: "AuthorAnnotationsContext",
  memory: "ProjectMemoryContext"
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
      const project = store.openProject();
      if (project.project.id !== projectId) throw new Error("Project not found");
      return project;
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
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby, async (input, project, context) => {
      const data = readProject(reader, project);
      const document = currentDocument(data, project);
      const selectedText = stringField(input, "selectedText");
      const supplied = stringField(input, "nearbyText");
      const text = getDocumentText(document.content);
      const anchor = selectionAnchor(input, document, text, selectedText);
      const nearbyText = supplied || (anchor === undefined ? "" : adaptiveNearbyText(
        text,
        anchor,
        nearbyTargetChars(context?.providerContextWindow ?? 64_000, context?.reservedOutputTokens ?? 8_192)
      ));
      if (!nearbyText) return [];
      return [manuscriptContribution("nearby-manuscript", nearbyText, document)];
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
    projectMemoryTool(reader)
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
        wordCount: wordCount(text),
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
      [...documents.map(documentVersion), annotationVersion(data, context.project.projectId)]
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
    const fingerprint = documentFingerprint(documents);
    const cursor = parseCursor(input.cursor, "read_full_manuscript", context.project.projectId, fingerprint);
    let documentIndex = cursor?.documentIndex ?? 0;
    let offset = cursor?.offset ?? 0;
    let remaining = input.targetChars ?? MAX_TARGET_CHARS;
    const items: unknown[] = [];
    while (documentIndex < documents.length && remaining > 0) {
      const document = documents[documentIndex];
      const text = getDocumentText(document.content);
      const excerpt = text.slice(offset, offset + remaining);
      items.push(chapterItem(document, excerpt, offset));
      remaining -= excerpt.length;
      offset += excerpt.length;
      if (offset >= text.length) {
        documentIndex += 1;
        offset = 0;
      }
    }
    const complete = documentIndex >= documents.length;
    return page(items, complete ? undefined : makeCursor({
      version: 1, tool: "read_full_manuscript", projectId: context.project.projectId,
      fingerprint, documentIndex, offset
    }), documents.map(documentVersion), !complete);
  }, cursorValidator(reader, "read_full_manuscript", (data) => documentFingerprint(orderedDocuments(data))));
}

function chapterTool(reader: ProjectContextReader): ToolDefinition<unknown, unknown> {
  return readTool("read_chapter", "Read a chapter or continue a large chapter read.", chapterInput, async (raw, context) => {
    const input = chapterInput.parse(raw);
    const data = readProject(reader, context.project);
    const document = projectDocument(data, input.documentId);
    const fingerprint = `${document.id}:${document.revision}`;
    const offset = parseCursor(input.cursor, "read_chapter", context.project.projectId, fingerprint)?.offset ?? 0;
    const text = getDocumentText(document.content);
    const excerpt = text.slice(offset, offset + (input.targetChars ?? DEFAULT_TARGET_CHARS));
    const end = offset + excerpt.length;
    const complete = end >= text.length;
    return page([chapterItem(document, excerpt, offset)], complete ? undefined : makeCursor({
      version: 1, tool: "read_chapter", projectId: context.project.projectId, fingerprint, offset: end
    }), [documentVersion(document)], !complete);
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
    const rangeText = blocks.slice(start, end + 1).map((item) => item.text).join("");
    const rangeStart = blocks[start]?.startChar ?? 0;
    const fingerprint = `${document.id}:${document.revision}:${start}:${end}`;
    const offset = parseCursor(input.cursor, "read_manuscript_range", context.project.projectId, fingerprint)?.offset ?? 0;
    const excerpt = rangeText.slice(offset, offset + (input.targetChars ?? DEFAULT_TARGET_CHARS));
    const nextOffset = offset + excerpt.length;
    const complete = nextOffset >= rangeText.length;
    return page([{
      ...chapterItem(document, excerpt, rangeStart + offset),
      startBlockId: `block-${start}`,
      endBlockId: `block-${end}`
    }], complete ? undefined : makeCursor({
      version: 1, tool: "read_manuscript_range", projectId: context.project.projectId, fingerprint, offset: nextOffset
    }), [documentVersion(document)], !complete);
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
    try { parseCursor(input.cursor, "read_manuscript_range", context.project.projectId, `${document.id}:${document.revision}:${start}:${end}`); }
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
    const fingerprint = `${documentFingerprint(selected)}:${JSON.stringify({ query, ids: input.documentIds ?? [] })}`;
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
    }), selected.map(documentVersion), !complete);
  }, async (raw, context) => {
    const input = searchInput.parse(raw);
    const data = safeRead(reader, context.project);
    if (!data.ok) return data.error;
    let selected: Document[];
    try { selected = selectDocuments(data.value, input.documentIds); }
    catch { return invalid("document-not-in-project", "A requested document is not in the current project"); }
    const fingerprint = `${documentFingerprint(selected)}:${JSON.stringify({ query: input.query.trim(), ids: input.documentIds ?? [] })}`;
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
    const fingerprint = `${documentFingerprint(documents)}:${annotationSignature}:${JSON.stringify(input.kinds ?? [])}`;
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
    try { parseCursor(input.cursor, "read_annotations", context.project.projectId, `${documentFingerprint(documents)}:${annotationSignature}:${JSON.stringify(input.kinds ?? [])}`); }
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
          : "project-memory.read";
  return { id, version: "1", activity: { key }, contribute };
}

function readProject(reader: ProjectContextReader, project: ProjectContext): ProjectData {
  const data = reader.read(project.projectId);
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

function documentFingerprint(documents: readonly Document[]): string {
  return documents.map((item) => `${item.id}:${item.revision}`).join("|");
}

function chapterItem(document: Document, text: string, startChar: number) {
  return {
    documentId: document.id,
    title: document.title,
    order: document.order,
    revision: document.revision,
    text,
    startChar,
    endChar: startChar + text.length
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

function nearbyTargetChars(contextWindow: number, reservedOutputTokens: number): number {
  const availableTokens = Math.max(0, contextWindow - reservedOutputTokens);
  return Math.max(1, Math.min(MAX_TARGET_CHARS, Math.floor(availableTokens * CHARS_PER_TOKEN * NEARBY_CONTEXT_SHARE)));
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
    : plainTextOffsetAtPosition(document.content.value, proseMirrorPosition));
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

function adaptiveNearbyText(text: string, selectionStart: number, targetChars: number): string {
  if (!text) return "";
  const center = Math.max(0, Math.min(text.length, selectionStart));
  const half = Math.floor(targetChars / 2);
  const start = Math.max(0, center - half);
  const end = Math.min(text.length, start + targetChars);
  const paragraphStart = start === 0 ? 0 : text.indexOf("\n", start);
  const paragraphEnd = end === text.length ? text.length : text.lastIndexOf("\n", end);
  const boundedStart = start === 0 ? 0 : paragraphStart >= 0 && paragraphStart < center ? paragraphStart + 1 : start;
  const boundedEnd = paragraphEnd > center ? paragraphEnd : end;
  return text.slice(boundedStart, Math.max(boundedStart, boundedEnd));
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

function documentBlocks(document: Document): { id: string; text: string; startChar: number }[] {
  const value = document.content.value;
  if (!value || Array.isArray(value) || typeof value !== "object" || !Array.isArray(value.content)) {
    return [{ id: "block-0", text: getDocumentText(document.content), startChar: 0 }];
  }
  const rawBlocks = value.content.map(rawNodeText);
  if (rawBlocks.length === 0) return [{ id: "block-0", text: "", startChar: 0 }];
  const rawText = rawBlocks.join("");
  const leading = rawText.length - rawText.trimStart().length;
  const contentEnd = rawText.trimEnd().length;
  let rawStart = 0;
  return rawBlocks.map((rawBlock, index) => {
    const rawEnd = rawStart + rawBlock.length;
    const visibleStart = Math.min(Math.max(rawStart, leading), contentEnd);
    const visibleEnd = Math.max(visibleStart, Math.min(rawEnd, contentEnd));
    const block = {
      id: `block-${index}`,
      text: rawText.slice(visibleStart, visibleEnd),
      startChar: Math.max(0, visibleStart - leading)
    };
    rawStart = rawEnd;
    return block;
  });
}

function rawNodeText(value: unknown): string {
  if (Array.isArray(value)) return value.map(rawNodeText).join("");
  if (!value || typeof value !== "object") return "";
  const node = value as Record<string, unknown>;
  const own = typeof node.text === "string" ? node.text : "";
  const children = Array.isArray(node.content) ? node.content.map(rawNodeText).join("") : "";
  const newline = ["paragraph", "heading", "blockquote", "listItem"].includes(String(node.type)) ? "\n" : "";
  return own + children + newline;
}

function plainTextOffsetAtPosition(value: unknown, position: number): number {
  const rawText = rawNodeText(value);
  const leading = rawText.length - rawText.trimStart().length;
  const walk = (nodeValue: unknown, nodeStart: number, outputStart: number, isDocument: boolean): number | undefined => {
    if (!nodeValue || typeof nodeValue !== "object" || Array.isArray(nodeValue)) return undefined;
    const node = nodeValue as Record<string, unknown>;
    if (typeof node.text === "string") {
      if (position >= nodeStart && position <= nodeStart + node.text.length) {
        return outputStart + Math.min(node.text.length, position - nodeStart);
      }
      return undefined;
    }
    const children = Array.isArray(node.content) ? node.content : [];
    let childPosition = isDocument ? nodeStart : nodeStart + 1;
    let childOutput = outputStart;
    for (const child of children) {
      const found = walk(child, childPosition, childOutput, false);
      if (found !== undefined) return found;
      childPosition += proseMirrorNodeSize(child);
      childOutput += rawNodeText(child).length;
    }
    return undefined;
  };
  const rawOffset = walk(value, 0, 0, true);
  if (rawOffset === undefined) throw new Error("Selection position is outside the current document");
  return Math.max(0, rawOffset - leading);
}

function proseMirrorNodeSize(value: unknown): number {
  if (!value || typeof value !== "object" || Array.isArray(value)) return 0;
  const node = value as Record<string, unknown>;
  if (typeof node.text === "string") return node.text.length;
  const contentSize = Array.isArray(node.content)
    ? node.content.reduce((total, child) => total + proseMirrorNodeSize(child), 0)
    : 0;
  return String(node.type) === "doc" ? contentSize : contentSize + 2;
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
    const start = Math.max(0, index - before);
    const end = Math.min(text.length, index + query.length + after);
    results.push({
      documentId: document.id,
      title: document.title,
      revision: document.revision,
      matchStart: index,
      matchEnd: index + query.length,
      excerptStart: start,
      excerptEnd: end,
      excerpt: text.slice(start, end)
    });
    offset = index + Math.max(1, needle.length);
  }
  return results;
}

function wordCount(text: string): number {
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
  const words = text.match(/[\p{Letter}\p{Number}]+/gu)?.filter((item) => !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(item)).length ?? 0;
  return cjk + words;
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
    try { parseCursor(input.cursor, tool, context.project.projectId, `${document.id}:${document.revision}`); }
    catch (cause) { return invalid("stale-cursor", cause instanceof Error ? cause.message : "Cursor is invalid"); }
    return { ok: true };
  };
}

function invalid(code: string, message: string) {
  return { ok: false as const, code, message, retryableByModel: true };
}
