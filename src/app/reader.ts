import { diffArrays } from "diff";
import { getDocumentText } from "../domain/document";
import type { ProjectData } from "../domain/project";
import { countManuscriptWords } from "../domain/wordCount";
import { orderedDocuments } from "../runtime/projectContext/data";
import { readerContext, readerNotesTool, readerTask } from "../runtime/readerTask";
import type { AgentRuntime } from "../runtime/runtime";
import type { ReaderNotes } from "../shared/story";
import type { StoryStore } from "../storage/StoryStore";

function manuscriptText(snapshot: ProjectData): string {
  return orderedDocuments(snapshot).map((document) => {
    const text = getDocumentText(document.content);
    return snapshot.project.manuscriptMode === "chapters" ? `# ${document.title}\n${text}` : text;
  }).join("\n");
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

function* readingPages(previous: string, current: string): Generator<string> {
  if (!previous) {
    yield* pages(current);
    return;
  }
  const changes = diffArrays(previous.split("\n"), current ? current.split("\n") : []);
  const last = changes.at(-1);
  const replaced = changes.at(-2);
  const continuation = last?.added ? last.value.splice(replaced?.removed ? replaced.value.length : 0) : [];
  if (last?.added && !last.value.length) changes.pop();
  const edits: string[] = [];
  for (const [index, change] of changes.entries()) {
    if (change.added || change.removed) {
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
    return { notes, readAt, progress, changed: manuscript !== manuscriptText(snapshot) };
  }

  async start(runtime: Pick<AgentRuntime, "start">, snapshot: ProjectData, restart: boolean, signal?: AbortSignal): Promise<void> {
    const projectId = snapshot.project.id;
    const previous = restart ? null : this.store.getReader(projectId);
    const manuscript = manuscriptText(snapshot);
    if (previous?.manuscript === manuscript) return;
    let notes = previous?.notes ?? "";
    const first = orderedDocuments(snapshot)[0];
    for (const page of readingPages(previous?.manuscript ?? "", manuscript)) {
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
      progress: `已读 ${snapshot.documents.reduce((sum, doc) => sum + countManuscriptWords(getDocumentText(doc.content)), 0).toLocaleString("zh-CN")} 字`
    });
  }
}
