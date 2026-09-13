import type { Annotation } from "../domain/annotation";
import type { Document } from "../domain/document";
import { getDocumentText } from "../domain/manuscript";
import type { ProjectData } from "../domain/project";
import type { JsonValue } from "../shared/json";
import { exportManuscriptSchema, type ExportManuscriptInput, type ExportOptions } from "../shared/export";

export type ExportNode = { type: string; text?: string; attrs?: Record<string, JsonValue>; marks?: ExportNode[]; content?: ExportNode[] };
export type ManuscriptExport = {
  options: ExportOptions;
  title: string;
  projectTitle: string;
  description: string;
  chapters: boolean;
  documents: Document[];
  annotations: Annotation[];
};

export function prepareManuscriptExport(project: ProjectData, input: ExportManuscriptInput): ManuscriptExport {
  const options = exportManuscriptSchema.parse(input);
  if (project.project.id !== options.projectId) throw new Error("导出项目不匹配");
  const requested = options.documentIds ? new Set(options.documentIds) : null;
  const documents = project.documents.filter((document) => !requested || requested.has(document.id))
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  if (!documents.length || (requested && documents.length !== requested.size)) throw new Error("要导出的章节已不在活动正文中，请重新选择");
  if (documents.some((document) => document.projectId !== options.projectId)) throw new Error("导出项目不匹配");
  const selected = new Set(documents.map((document) => document.id));
  const snapshot = structuredClone({
    options,
    title: project.storyInfo.title,
    projectTitle: project.project.title,
    description: project.storyInfo.description,
    chapters: project.project.manuscriptMode === "chapters",
    documents,
    annotations: options.includeAnnotations
      ? project.annotations.filter((annotation) => annotation.projectId === options.projectId && selected.has(annotation.documentId)) : []
  });
  for (const document of snapshot.documents) exportNode(document.content.value);
  return snapshot;
}

const nodeTypes = new Set(["doc", "paragraph", "heading", "blockquote", "bulletList", "orderedList", "listItem", "horizontalRule", "codeBlock", "text", "hardBreak"]);
const markTypes = new Set(["bold", "italic", "strike", "code", "link", "underline"]);

export function exportNode(value: JsonValue): ExportNode {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.type !== "string" || !nodeTypes.has(value.type)) {
    throw new Error("正文包含暂不支持导出的内容，未生成文件");
  }
  const node = value as unknown as ExportNode;
  for (const child of node.content ?? []) exportNode(child as unknown as JsonValue);
  if (node.marks?.some((mark) => !markTypes.has(mark.type))) throw new Error("正文包含暂不支持导出的格式，未生成文件");
  return node;
}

export function exportPlainText(snapshot: ManuscriptExport): string {
  const parts: string[] = [];
  if (snapshot.options.includeTitle && snapshot.title) parts.push(snapshot.title);
  if (snapshot.options.includeStoryInfo && snapshot.description) parts.push(snapshot.description);
  for (const document of snapshot.documents) {
    parts.push(snapshot.chapters ? `${document.title}\n\n${getDocumentText(document.content)}` : getDocumentText(document.content));
  }
  if (snapshot.annotations.length) {
    parts.push("作者批注");
    for (const annotation of snapshot.annotations) {
      const document = snapshot.documents.find((item) => item.id === annotation.documentId)!;
      parts.push(`${snapshot.chapters ? `${document.title}\n` : ""}原文：${annotation.anchor.quote}\n批注：${annotation.text}`);
    }
  }
  return `${parts.join("\n\n")}\n`;
}

export function exportMarkdown(snapshot: ManuscriptExport): string {
  const parts: string[] = [];
  if (snapshot.options.includeTitle && snapshot.title) parts.push(`# ${escapeMarkdown(snapshot.title)}`);
  if (snapshot.options.includeStoryInfo && snapshot.description) parts.push(escapeMarkdown(snapshot.description));
  for (const document of snapshot.documents) {
    if (snapshot.chapters) parts.push(`# ${escapeMarkdown(document.title)}`);
    parts.push(markdownNode(exportNode(document.content.value)));
  }
  if (snapshot.annotations.length) {
    parts.push("# 作者批注");
    for (const annotation of snapshot.annotations) {
      const document = snapshot.documents.find((item) => item.id === annotation.documentId)!;
      if (snapshot.chapters) parts.push(`## ${escapeMarkdown(document.title)}`);
      parts.push(escapeMarkdown(annotation.anchor.quote).split("\n").map((line) => `> ${line}`).join("\n"), escapeMarkdown(annotation.text));
    }
  }
  return `${parts.join("\n\n")}\n`;
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]<>()#+.!|~-]/gu, "\\$&");
}

function markdownNode(node: ExportNode): string {
  const children = node.content ?? [];
  switch (node.type) {
    case "text": {
      const raw = node.text ?? "";
      const code = node.marks?.some((mark) => mark.type === "code");
      const fence = "`".repeat(Math.max(0, ...Array.from(raw.matchAll(/`+/gu), (match) => match[0].length)) + 1);
      let text = code ? `${fence} ${raw} ${fence}` : escapeMarkdown(raw);
      for (const mark of node.marks ?? []) {
        if (mark.type === "bold") text = `**${text}**`;
        if (mark.type === "italic") text = `*${text}*`;
        if (mark.type === "strike") text = `~~${text}~~`;
        if (mark.type === "underline") text = `<u>${text}</u>`;
        if (mark.type === "link" && typeof mark.attrs?.href === "string") text = `[${text}](<${mark.attrs.href.replace(/[<>\s]/gu, (character) => encodeURIComponent(character))}>)`;
      }
      return text;
    }
    case "hardBreak": return "  \n";
    case "horizontalRule": return "---";
    case "paragraph": return children.map(markdownNode).join("");
    case "heading": return `${"#".repeat(Math.max(1, Math.min(6, Number(node.attrs?.level) || 1)))} ${children.map(markdownNode).join("")}`;
    case "blockquote": return children.map(markdownNode).join("\n\n").split("\n").map((line) => `> ${line}`).join("\n");
    case "codeBlock": {
      const text = children.map((child) => child.text ?? "").join("");
      const fence = "`".repeat(Math.max(2, ...Array.from(text.matchAll(/`+/gu), (match) => match[0].length)) + 1);
      return `${fence}\n${text}\n${fence}`;
    }
    case "bulletList":
    case "orderedList": return children.map((child, index) => {
      const prefix = node.type === "bulletList" ? "- " : `${(Number(node.attrs?.start) || 1) + index}. `;
      return markdownNode(child).split("\n").map((line, lineIndex) => `${lineIndex ? " ".repeat(prefix.length) : prefix}${line}`).join("\n");
    }).join("\n");
    default: return children.map(markdownNode).join("\n\n");
  }
}
