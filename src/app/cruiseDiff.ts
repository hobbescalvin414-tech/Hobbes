import { diffArrays } from "diff";
import type { CruiseBaseline } from "../domain/cruise";
import { projectManuscriptParagraphs } from "../domain/manuscript";
import { orderedDocuments, type ProjectData } from "../domain/project";
import { hobbesText } from "../runtime/projectContext/manuscript";

type Chapter = CruiseBaseline["chapters"][number];

// One successful snapshot per project. Reuse unchanged chapters, even after reordering.
export function cruiseBaseline(project: ProjectData, previous?: CruiseBaseline): CruiseBaseline {
  const prior = new Map(previous?.chapters.map(c => [c.id, c]));
  const chapters = orderedDocuments(project).map(document => {
    const { id, title, revision } = document;
    const old = prior.get(id);
    if (old?.revision === revision) return { ...old, title };
    const text = hobbesText(document);
    const paragraphs = projectManuscriptParagraphs(document.content).map(p => text.slice(p.startChar, p.endChar));
    return { id, title, revision, paragraphs };
  });
  const active = new Set(chapters.map(c => c.id));
  const annotations = project.annotations
    .filter(a => a.projectId === project.project.id && active.has(a.documentId))
    .map(({ id, documentId, text, anchor, kind }) => ({ id, documentId, text, quote: anchor.quote, kind }));
  const { title, description } = project.storyInfo;
  return { chapters, story: { title, description }, annotations };
}

function excerpt(value: string, limit = 150) {
  const chars = Array.from(value.slice(0, limit * 2 + 2));
  return JSON.stringify(chars.length > limit ? chars.slice(0, limit).join("") + "…" : value);
}

// A one-word edit at the end of a long paragraph needs the changed phrase, not two identical openings.
function replacement(before: string, after: string) {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  start = Math.max(0, start - 45);
  if (start && /[\uDC00-\uDFFF]/.test(before[start])) start--;
  const sample = (text: string) => excerpt((start ? "…" : "") + text.slice(start, start + 310));
  return `旧稿${sample(before)} → 新稿${sample(after)}`;
}

function range(start: number, length: number) {
  return length === 1 ? `第${start}段` : `第${start}～${start + length - 1}段`;
}

function paragraphChanges(before: Chapter, after: Chapter): string[] {
  if (before.revision === after.revision) return [];
  const from = before.paragraphs, to = after.paragraphs;
  if (to.length > from.length && from.every((line, i) => line === to[i])) {
    return [`新增 现${range(from.length + 1, to.length - from.length)} ${excerpt(to.slice(from.length, from.length + 151).join("\n"))}`];
  }
  // A replaced book must not turn into an unbounded edit-distance search on the main thread.
  const parts = diffArrays(before.paragraphs, after.paragraphs, { maxEditLength: 400 });
  if (!parts) return [`大幅改动，原${before.paragraphs.length}段，现${after.paragraphs.length}段，请按章回读`];
  const changes: string[] = [];
  let old = 1, current = 1;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const n = part.value.length;
    if (part.removed) {
      const next = parts[i + 1];
      if (next?.added) {
        changes.push(`改写 原${range(old, n)} → 现${range(current, next.value.length)}，${replacement(part.value.join("\n"), next.value.join("\n"))}`);
        current += next.value.length;
        i++;
      } else {
        changes.push(`删除 原${range(old, n)}，旧稿${excerpt(part.value.join("\n"))}`);
      }
      old += n;
    } else if (part.added) {
      changes.push(`新增 现${range(current, n)} ${excerpt(part.value.join("\n"))}`);
      current += n;
    } else {
      current += n;
      old += n;
    }
  }
  return changes;
}

export function cruiseDiff(previous: CruiseBaseline | undefined, current: CruiseBaseline): string {
  if (!previous) return "首次巡航或升级后尚无对照稿。请按当前作品建立认识。";
  const overview: string[] = [], details: string[] = [];
  const old = new Map(previous.chapters.map((c, i) => [c.id, { chapter: c, position: i + 1 }]));
  const active = new Set(current.chapters.map(c => c.id));
  const priorOrder = previous.chapters.filter(c => active.has(c.id)).map(c => c.id);
  let existing = 0;
  if (previous.story.title !== current.story.title) overview.push("作品标题已修改 " + replacement(previous.story.title, current.story.title));
  if (previous.story.description !== current.story.description) overview.push("故事设定已修改 " + replacement(previous.story.description, current.story.description));
  for (const [id, { position }] of old) {
    if (!active.has(id)) overview.push(`原第${position}章已移出正文`);
  }
  const notes = new Map(previous.annotations.map(a => [a.id, a]));
  for (const note of current.annotations) {
    const prior = notes.get(note.id);
    notes.delete(note.id);
    if (prior && JSON.stringify(prior) === JSON.stringify(note)) continue;
    const label = `批注 ${note.id}（文档 ${note.documentId}）`;
    if (!prior) overview.push("新增" + label + excerpt(note.text, 80));
    else {
      const change = prior.text !== note.text ? replacement(prior.text, note.text) : "标注位置或类型变化";
      overview.push("改动" + label + change);
    }
  }
  for (const note of notes.values()) {
    if (active.has(note.documentId)) overview.push(`删除批注 ${note.id}（文档 ${note.documentId}）`);
  }
  current.chapters.forEach((chapter, i) => {
    const before = old.get(chapter.id);
    const label = `第${i + 1}章 ${excerpt(chapter.title, 48)}（文档 ${chapter.id}）`;
    if (!before) {
      overview.push(`新增章节 ${label}，共${chapter.paragraphs.length}段`);
      if (chapter.paragraphs.length) details.push(`第${i + 1}章开头 ${excerpt(chapter.paragraphs[0])}`);
      return;
    }
    const changes: string[] = [];
    if (priorOrder[existing++] !== chapter.id) changes.push(`原第${before.position}章，顺序调整`);
    if (before.chapter.title !== chapter.title) changes.push(`原名${excerpt(before.chapter.title, 48)}`);
    const edits = paragraphChanges(before.chapter, chapter);
    if (edits.length) changes.push(`正文变动${edits.length}处`);
    if (changes.length) overview.push(label + " " + changes.join("，"));
    for (const edit of edits) details.push(`第${i + 1}章 ${edit}`);
  });
  if (!overview.length) return "相比上次成功巡航，编号段落、章节结构、故事信息和批注无实质变化。";
  // Keep a complete location list ahead of excerpts when possible. Never cut a record in half.
  let report = "自上次成功巡航以来的净变化（正文仅摘录改动片段）";
  for (const line of [...overview, ...details]) {
    if (report.length + line.length > 5600) {
      return report + "\n改动较多，未全部列出。请查看章节概况、相关正文和批注核实。";
    }
    report += "\n" + line;
  }
  return report;
}
