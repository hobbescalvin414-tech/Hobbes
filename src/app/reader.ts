import { diffArrays } from "diff";
import { visitManuscriptText } from "../domain/manuscript";
import { orderedDocuments, type ProjectData } from "../domain/project";
import type { ReaderChapter } from "../domain/reader";
import { countManuscriptWords } from "../domain/wordCount";
import { readerContext, readerNotesTool, readerTask } from "../runtime/readerTask";
import type { AgentRuntime } from "../runtime/runtime";
import type { ReaderNotes, ReaderView } from "../shared/story";
import type { StoryStore } from "../storage/StoryStore";

function readingCopy(snapshot: ProjectData) {
  let hasStrikes = false;
  const manuscript = orderedDocuments(snapshot).map(({ id, title, revision, content }) => {
    let text = "";
    visitManuscriptText(content, (part, struck) => {
      if (struck) hasStrikes = true;
      else text += part;
    });
    return { id, title, revision, text };
  });
  return { manuscript, hasStrikes };
}

function manuscriptText(items: ReaderChapter[], chaptered: boolean): string {
  return items.map(({ title, text }) => chaptered ? `# ${title}\n${text}` : text).join("\n");
}

function hasChanges(previous: ReaderChapter[] | string, current: ReaderChapter[], chaptered: boolean): boolean {
  if (typeof previous === "string") return previous !== manuscriptText(current, chaptered);
  return previous.length !== current.length || previous.some(({ id, title, text }, index) => {
    const chapter = current[index];
    return id !== chapter.id || title !== chapter.title || text !== chapter.text;
  });
}

function* pages(text: string): Generator<string> {
  let page = "";
  for (const line of text.split("\n")) {
    for (const part of line.match(/[\s\S]{1,6000}/gu) ?? [""]) {
      if (page.length + part.length > 6000 && page.trim()) {
        yield page;
        page = "";
      }
      page += part + "\n";
    }
  }
  if (page.trim()) yield page;
}

function* readingPages(previous: string, current: string, hideDeleted: boolean, removedChapters: number[]): Generator<string> {
  const deletion = removedChapters.length ? `原第 ${removedChapters.join("、")} 章已删。` : "";
  if (!previous) {
    yield* pages(deletion ? `前文改动\n${deletion}\n${current}` : current);
    return;
  }
  const changes = diffArrays(previous.split("\n"), current ? current.split("\n") : []);
  const last = changes.at(-1);
  const replaced = changes.at(-2);
  const continuation = last?.added ? last.value.splice(replaced?.removed ? replaced.value.length : 0) : [];
  if (last?.added && !last.value.length) changes.pop();
  const edits: string[] = deletion ? [deletion] : [];
  for (const [index, change] of changes.entries()) {
    if (change.removed && hideDeleted) {
      edits.push("旧文已删");
    } else if (change.added || change.removed) {
      for (const line of change.value) edits.push(`${change.added ? "新文" : "旧文已删"}｜${line}`);
    } else {
      if (index > 0) edits.push(`下文｜${change.value[0]}`);
      if (index < changes.length - 1) edits.push(`\n上文｜${change.value.at(-1)}`);
    }
  }
  for (const page of pages(edits.join("\n"))) yield "前文改动\n" + page;
  if (continuation.length) {
    const context = changes.at(-1)?.value.at(-1);
    yield* pages(`上文｜${context}\n续文\n${continuation.join("\n")}`);
  }
}

export class ReaderService {
  readonly tools = [readerNotesTool((snapshot) => this.get(snapshot))];
  readonly context = readerContext;

  constructor(private readonly store: StoryStore) {}

  get(snapshot: ProjectData): ReaderNotes | null {
    const state = this.store.getReader(snapshot.project.id);
    if (!state) return null;
    const { notes, readAt, progress, manuscript } = state;
    return { notes, readAt, progress, changed: hasChanges(manuscript, readingCopy(snapshot).manuscript, snapshot.project.manuscriptMode === "chapters") };
  }

  getWithVersions(snapshot: ProjectData): ReaderView | null {
    const reader = this.get(snapshot);
    return reader && {
      ...reader,
      structureRevision: snapshot.project.structureRevision,
      versions: snapshot.documents.map(({ id, revision }) => ({ id, revision }))
    };
  }

  async start(runtime: Pick<AgentRuntime, "start">, snapshot: ProjectData, restart: boolean, signal?: AbortSignal): Promise<void> {
    const projectId = snapshot.project.id;
    const previous = restart ? null : this.store.getReader(projectId);
    const { manuscript, hasStrikes } = readingCopy(snapshot);
    const chaptered = snapshot.project.manuscriptMode === "chapters";
    if (previous && !hasChanges(previous.manuscript, manuscript, chaptered)) {
      if (typeof previous.manuscript === "string") {
        signal?.throwIfAborted();
        this.store.saveReader(projectId, { ...previous, manuscript });
      }
      return;
    }
    const active = new Set(manuscript.map(chapter => chapter.id));
    const baseline = previous?.manuscript ?? [];
    // Legacy chapter snapshots have no IDs. Only send current text and deletion markers on transition.
    const removed = typeof baseline === "string" ? [] : baseline.flatMap((chapter, index) => active.has(chapter.id) ? [] : [index + 1]);
    const before = typeof baseline === "string" ? baseline : manuscriptText(baseline.filter(chapter => active.has(chapter.id)), chaptered);
    // A previous snapshot can still contain words the author has since struck out.
    const hideDeleted = hasStrikes || (chaptered && typeof baseline === "string");
    let notes = previous?.notes ?? "";
    const first = manuscript[0];
    for (const page of readingPages(before, manuscriptText(manuscript, chaptered), hideDeleted, removed)) {
      signal?.throwIfAborted();
      // No project snapshot or history is carried into the next page.
      const handle = runtime.start(readerTask, { notes, page }, {
        projectId, currentDocumentId: first.id, currentDocumentRevision: first.revision
      });
      const cancel = () => handle.cancel();
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        notes = (await handle.result).value.notes;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    }
    signal?.throwIfAborted();
    this.store.saveReader(projectId, {
      notes, manuscript, readAt: new Date().toISOString(),
      progress: `已读 ${manuscript.reduce((sum, chapter) => sum + countManuscriptWords(chapter.text), 0).toLocaleString("zh-CN")} 字`
    });
  }
}
