import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as React from "react";
import type { ReactElement, ReactNode } from "react";
import type { DocumentContent, SaveDocumentResult } from "../src/domain/document";
import type { ProjectData } from "../src/domain/project";
import { defaultEditorPreferences } from "../src/domain/preferences";
import { MemoryStore } from "../src/storage/MemoryStore";

// Exercise actual component callbacks and hooks without a DOM. This harness
// models render/effect lifetimes; native focus, inert and IME need UI acceptance.
const hooks = vi.hoisted(() => ({
  cursor: 0, slots: [] as unknown[], dirty: false,
  effects: new Map<number, { deps?: readonly unknown[]; cleanup?: () => void }>(),
  scheduled: [] as (() => void)[]
}));
vi.mock("react", async (original) => ({
  ...await original<typeof React>(),
  useState<T>(initial: T | (() => T)) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === "function" ? (initial as () => T)() : initial;
    return [hooks.slots[index], (value: T | ((previous: T) => T)) => {
      const previous = hooks.slots[index] as T;
      const next = typeof value === "function" ? (value as (previous: T) => T)(previous) : value;
      hooks.dirty ||= !Object.is(previous, next);
      hooks.slots[index] = next;
    }];
  },
  useRef<T>(initial: T) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
    return hooks.slots[index];
  },
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
    const index = hooks.cursor++;
    const previous = hooks.effects.get(index);
    if (deps && previous?.deps && deps.length === previous.deps.length && deps.every((value, offset) => Object.is(value, previous.deps![offset]))) return;
    hooks.scheduled.push(() => {
      previous?.cleanup?.();
      const cleanup = effect();
      hooks.effects.set(index, { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined });
    });
  },
  useMemo<T>(factory: () => T) { hooks.cursor++; return factory(); },
  useCallback<T>(callback: T) { hooks.cursor++; return callback; }
}));
vi.mock("../src/renderer/src/writing/WritingScreen", () => ({ WritingScreen: () => null }));

import { DocumentService } from "../src/app/documentService";
import { RecoveryDialog } from "../src/renderer/src/recovery/RecoveryDialog";
import { ErrorToast } from "../src/renderer/src/ErrorToast";
import { App } from "../src/renderer/src/App";
import { WritingScreen } from "../src/renderer/src/writing/WritingScreen";
import { ProjectList } from "../src/renderer/src/project/ProjectList";
import { StoryInfoDialog } from "../src/renderer/src/story/StoryInfoDialog";
import { TrashConfirmDialog } from "../src/renderer/src/trash/TrashConfirmDialog";
import { TrashDialog } from "../src/renderer/src/trash/TrashDialog";
import { useStuckSession } from "../src/renderer/src/stuck/useStuckSession";
import type { StuckDraft, StuckSaveResult } from "../src/shared/stuck";

function render<T>(component: () => T): T {
  let output!: T;
  for (let tries = 0; tries < 20; tries++) {
    hooks.cursor = 0;
    hooks.dirty = false;
    output = component();
    for (const effect of hooks.scheduled.splice(0)) effect();
    if (!hooks.dirty) return output;
  }
  throw new Error("Renderer did not settle");
}
function find<P>(node: ReactNode, type: unknown): P {
  const element = node as ReactElement<{ children?: ReactNode }> | null;
  if (element && element.type === type) return element.props as P;
  const children = Array.isArray(node) ? node : element?.props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child == null) continue;
    try { return find<P>(child, type); } catch { /* Keep searching sibling elements. */ }
  }
  throw new Error("Element not found");
}
function all(node: ReactNode, type: string): ReactElement<Record<string, unknown>>[] {
  const element = node as ReactElement<{ children?: ReactNode }> | null;
  const children = Array.isArray(node) ? node : element?.props?.children;
  return [
    ...(element?.type === type ? [element as ReactElement<Record<string, unknown>>] : []),
    ...(Array.isArray(children) ? children : [children]).flatMap((child) => child && typeof child === "object" ? all(child, type) : [])
  ];
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const content = (text: string): DocumentContent => ({ schemaVersion: 1, value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] } });
const noopSubscribe = () => () => undefined;
async function settle() { for (let index = 0; index < 12; index++) { await Promise.resolve(); render(App); } }
type WritingProps = Parameters<typeof WritingScreen>[0];
const writing = (): WritingProps => find(render(App), WritingScreen);

function fixture() {
  const store = new MemoryStore();
  const a = store.createProject({ template: "chapters", projectTitle: "Synthetic A" });
  store.createDocument({ projectId: a.project.id, afterDocumentId: a.documents[0].id, expectedStructureRevision: a.project.structureRevision });
  const project = store.getProject(a.project.id);
  const b = store.createProject({ template: "single", projectTitle: "Synthetic B" });
  const documents = new DocumentService(store);
  const api = {
    listProjects: vi.fn(async () => store.listProjects()), lastOpenedProject: vi.fn(async () => project.project.id),
    getEditorPreferences: vi.fn(async () => defaultEditorPreferences()),
    getDeveloperLog: vi.fn(async () => ({ available: false, events: [] })),
    openProject: vi.fn(async ({ projectId }: { projectId: string }) => ({ ...store.getProject(projectId), recoveryDocumentIds: store.recoveryDocumentIds(projectId) })),
    createProject: vi.fn(async () => b),
    getCruiseSettings: vi.fn(async () => ({ settings: { mode: "off" }, disclosure: {} })),
    getCruiseStatus: vi.fn(async ({ projectId }: { projectId: string }) => ({ projectId })),
    resolveDocumentRecovery: vi.fn(async ({ projectId, documentId, action, expectedRevision }: {
      projectId: string; documentId: string; action: "use-recovery" | "discard-recovery"; expectedRevision: number;
    }) => documents.resolveRecovery(projectId, documentId, action, expectedRevision)),
    onCloseRequested: vi.fn<(callback: () => void) => () => void>(noopSubscribe), closeReady: vi.fn(async () => undefined),
    onCruiseStatus: noopSubscribe, onStuckActivity: noopSubscribe, onReviewActivity: noopSubscribe,
    listReviewReports: vi.fn(async () => []),
    cancelCruise: vi.fn(async () => undefined), cancelStuck: vi.fn(async () => undefined), discardStuck: vi.fn(async () => undefined), cancelReview: vi.fn(async () => undefined),
    saveDocument: vi.fn(async (input: { id: string; content: DocumentContent; expectedRevision: number; baseContent: DocumentContent }) => documents.save(input.id, input.content, input.expectedRevision, input.baseContent)),
    renameDocument: vi.fn(async (input: Parameters<MemoryStore["renameDocument"]>[0]) => store.renameDocument(input)),
    createDocument: vi.fn(async (input: Parameters<MemoryStore["createDocument"]>[0]) => store.createDocument(input)),
    getMemory: vi.fn(async () => project.memory),
    getStoryData: vi.fn(async (_id: string, section: string) => ({
      section, reader: { changed: false, structureRevision: project.project.structureRevision,
        versions: project.documents.map(({ id, revision }) => ({ id, revision })) }
    })),
    listTrashedDocuments: vi.fn(async () => []), listTrashedTags: vi.fn(async () => []),
    moveDocumentToTrash: vi.fn(async (input: Parameters<MemoryStore["moveDocumentToTrash"]>[0]) => store.moveDocumentToTrash(input)),
    restoreDocument: vi.fn(async (input: Parameters<MemoryStore["restoreDocument"]>[0]) => store.restoreDocument(input)),
    startStuck: vi.fn(async () => ({ sessionId: "session", recognition: "recognized", question: "question" }))
  };
  vi.stubGlobal("window", { hobbes: api, innerHeight: 800, document: { getElementById: () => null }, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  return { api, store, project, b };
}

beforeEach(() => {
  hooks.cursor = 0; hooks.slots = []; hooks.effects.clear(); hooks.scheduled = []; hooks.dirty = false;
  vi.useFakeTimers();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal("requestAnimationFrame", () => 0);
});
afterEach(() => {
  for (const effect of hooks.effects.values()) effect.cleanup?.();
  vi.useRealTimers(); vi.unstubAllGlobals();
});

describe("App project lifetimes", () => {
  it("flushes the latest project from the close listener registered on startup", async () => {
    const { api, b, store } = fixture();
    await settle();
    const close = api.onCloseRequested.mock.calls[0][0];
    writing().onBack();
    await settle();
    const list = find<Parameters<typeof ProjectList>[0]>(render(App), ProjectList);
    await list.onOpen(b.project.id);
    await settle();
    const id = b.documents[0].id;
    writing().onContentChange(id, content("Final edit"));
    close();
    expect(api.closeReady).not.toHaveBeenCalled();
    await settle();
    expect(api.saveDocument).toHaveBeenCalledBefore(api.closeReady);
    expect(store.getDocument(id)?.content).toEqual(content("Final edit"));
    expect(api.closeReady).toHaveBeenCalledExactlyOnceWith({ quit: false });
  });

  it("ignores stale cruise settings and status after opening a different project", async () => {
    const { api, b } = fixture();
    const pending = deferred<Awaited<ReturnType<typeof api.getCruiseSettings>>>();
    api.getCruiseSettings.mockReturnValueOnce(pending.promise);
    await settle();
    writing().onBack();
    await settle();
    const list = find<Parameters<typeof ProjectList>[0]>(render(App), ProjectList);
    await list.onOpen(b.project.id);
    await settle();
    pending.resolve({ settings: { mode: "quiet" }, disclosure: {} });
    await settle();
    expect(writing().cruiseMode).toBe("off");
    expect(writing().cruiseStatus?.projectId).toBe(b.project.id);
  });

  it("moves the active chapter only after confirmation and flushing edits", async () => {
    const { api, project } = fixture();
    await settle();
    const [first, second] = project.documents;
    writing().onContentChange(first.id, content("Not yet saved"));
    writing().onTrashDocument(first);
    expect(api.moveDocumentToTrash).not.toHaveBeenCalled();
    const dialog = find<Parameters<typeof TrashConfirmDialog>[0]>(render(App), TrashConfirmDialog);
    await dialog.onConfirm();
    await settle();
    expect(api.saveDocument).toHaveBeenCalledBefore(api.moveDocumentToTrash);
    expect(writing().data.documents).toEqual([second]);
    expect(writing().active.id).toBe(second.id);
  });

  it("waits for recovery checks before editing and allows deferring a choice until reopening", async () => {
    const { api, store, project } = fixture();
    const chapter = project.documents[0];
    store.saveDocumentRecovery(chapter.id, chapter.revision, content("local"));
    const check = deferred<Awaited<ReturnType<typeof api.openProject>>>();
    api.openProject.mockReturnValueOnce(check.promise);
    await settle();
    expect(api.openProject).toHaveBeenCalled();
    expect(writing).toThrow("Element not found");
    check.resolve({ ...project, recoveryDocumentIds: [chapter.id] });
    await settle();
    const dialog = () => find<Parameters<typeof RecoveryDialog>[0]>(render(App), RecoveryDialog);
    writing().onContentChange(chapter.id, content("blocked"));
    await dialog().onBack!();
    await settle();
    expect(api.saveDocument).not.toHaveBeenCalled();
    const list = find<Parameters<typeof ProjectList>[0]>(render(App), ProjectList);
    await list.onOpen(project.project.id);
    await settle();
    await dialog().onResolve("use-recovery");
    expect(writing().data.documents[0].content).toEqual(content("local"));
  });

  it.each(["open", "save"])("handles every chapter conflict on %s and keeps failed resolutions retryable", async (when) => {
    const { api, store, project } = fixture();
    const dialog = () => find<Parameters<typeof RecoveryDialog>[0]>(render(App), RecoveryDialog);
    if (when === "save") await settle();
    for (const chapter of project.documents) {
      if (when === "open") store.saveDocumentRecovery(chapter.id, chapter.revision, content("local"));
      else {
        store.saveDocument(chapter.id, content("remote"), chapter.revision);
        writing().onContentChange(chapter.id, content("local"));
      }
    }
    if (when === "save") await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(writing().closing).toBe(true);
    expect(dialog().title).toBe("第 1 章");
    api.resolveDocumentRecovery.mockRejectedValueOnce(new Error("retry"));
    await dialog().onResolve("use-recovery");
    expect(dialog().error).toBe("retry");
    await dialog().onResolve("use-recovery");
    expect(dialog().title).toBe("第 2 章");
    expect(dialog().error).toBeNull();
    await dialog().onResolve("discard-recovery");
    expect(writing().closing).toBe(false);
    expect(store.recoveryDocumentIds(project.project.id)).toEqual([]);
    expect(writing().data.documents[0].content).toEqual(content("local"));
    expect(writing().data.documents[1]).toEqual(store.getDocument(project.documents[1].id));
  });

  it("keeps a same-batch edit when a rename returns and flushes inactive chapters before creation", async () => {
    const { api, project } = fixture();
    await settle();
    const [first, second] = project.documents;
    const screen = writing();
    screen.onTitleChange(first.id, "New title");
    screen.onTitleBlur(first.id, "New title");
    screen.onContentChange(second.id, content("same batch"));
    await Promise.resolve();
    await settle();
    expect(writing().data.documents[1].content).toEqual(content("same batch"));
    writing().onActivate(first.id);
    writing().onCreateDocument();
    await settle();
    expect(api.saveDocument).toHaveBeenCalledBefore(api.createDocument);
  });

  it.each(["content", "chapter"])("flags a saved %s change on the open reader without reloading the manuscript", async (kind) => {
    const { api, project } = fixture();
    await settle();
    writing().onOpenSidebar("reader");
    await settle();
    expect(writing().story.changed).toBe(false);
    const id = project.documents[0].id;
    if (kind === "content") {
      writing().onContentChange(id, content("雨停了。"));
      expect(writing().story.changed).toBe(false);
      await vi.advanceTimersByTimeAsync(500);
    } else {
      writing().onTitleChange(id, "雨后");
      expect(writing().story.changed).toBe(false);
      writing().onTitleBlur(id, "雨后");
    }
    await settle();
    expect(writing().story.changed).toBe(true);
    expect(api.getStoryData.mock.calls).toEqual([[project.project.id, "reader"]]);
  });

  it("serializes project creation against opening another manuscript until creation finishes", async () => {
    const { api, project, b } = fixture();
    api.lastOpenedProject.mockResolvedValue(null as never);
    await settle();
    const created = deferred<ProjectData>(); api.createProject.mockReturnValue(created.promise);
    const list = find<Parameters<typeof ProjectList>[0]>(render(App), ProjectList);
    const creation = list.onCreate("single", "Synthetic new project");
    // A second click can arrive before React replaces the project-list surface.
    await list.onOpen(project.project.id);
    await settle();
    expect(api.openProject).not.toHaveBeenCalled();
    expect(() => find(render(App), WritingScreen)).toThrow("Element not found");
    expect(() => find(render(App), ProjectList)).toThrow("Element not found");
    created.resolve(b); await creation; await settle();
    expect(writing().data.project.id).toBe(b.project.id);
    writing().onContentChange(b.documents[0].id, content("First edit after creation"));
    await vi.advanceTimersByTimeAsync(500);
    expect(api.saveDocument.mock.calls.at(-1)![0]).toMatchObject({ id: b.documents[0].id, content: content("First edit after creation") });
  });

  it("returns a failed project creation to the list and releases the transition lock for opening", async () => {
    const { api, project } = fixture();
    api.lastOpenedProject.mockResolvedValue(null as never);
    await settle();
    const created = deferred<ProjectData>(); api.createProject.mockReturnValue(created.promise);
    const creation = find<Parameters<typeof ProjectList>[0]>(render(App), ProjectList).onCreate("single", "Synthetic failure");
    created.reject(new Error("Synthetic creation failed"));
    await creation; await settle();
    const list = find<Parameters<typeof ProjectList>[0]>(render(App), ProjectList);
    expect(list.error).toBe("Synthetic creation failed");
    await list.onOpen(project.project.id); await settle();
    expect(writing().data.project.id).toBe(project.project.id);
  });

  it("merges a delayed chapter creation without resetting other chapter buffers, titles or save revisions", async () => {
    const { api, project, store } = fixture();
    await settle();
    const response = deferred<ReturnType<MemoryStore["createDocument"]>>();
    api.createDocument.mockReturnValue(response.promise);
    writing().onCreateDocument();
    await settle();
    const result = store.createDocument(api.createDocument.mock.calls[0][0]);
    const existing = project.documents[1];
    writing().onContentChange(existing.id, content("Synthetic edit while creation is pending"));
    render(App);
    writing().onTitleChange(existing.id, "Pending title");
    render(App);
    await vi.advanceTimersByTimeAsync(500);
    render(App);
    const savedRevision = writing().data.documents[1].revision;
    response.resolve(result);
    await settle();
    const kept = writing().data.documents.find((document) => document.id === existing.id)!;
    expect(kept).toMatchObject({ title: "Pending title", revision: savedRevision, content: content("Synthetic edit while creation is pending") });
    writing().onContentChange(existing.id, content("Next edit"));
    await vi.advanceTimersByTimeAsync(500);
    expect(api.saveDocument.mock.calls.at(-1)![0].expectedRevision).toBe(savedRevision);
  });

  it("keeps a newer rename result when an older create response arrives and tracks its newly discovered chapter", async () => {
    const { api, store, project } = fixture(); await settle();
    const response = deferred<ReturnType<MemoryStore["createDocument"]>>();
    api.createDocument.mockReturnValue(response.promise);
    writing().onCreateDocument(); await settle();
    const created = store.createDocument(api.createDocument.mock.calls[0][0]);
    const newDocument = created.documents.find((document) => !project.documents.some((old) => old.id === document.id))!;
    const original = project.documents[0];
    // Deliver a newer acknowledged structure before the older create response.
    // The renderer must handle version ordering independently of IPC latency.
    api.renameDocument.mockImplementation(async (input) => store.renameDocument({ ...input, expectedStructureRevision: store.getProject(project.project.id).project.structureRevision }));
    writing().onTitleChange(original.id, "Newer structure title"); render(App);
    writing().onTitleBlur(original.id, "Newer structure title"); await settle();
    const revision = writing().data.project.structureRevision;
    response.resolve(created); await settle();
    expect(writing().active.id).toBe(original.id);
    expect(writing().data.project.structureRevision).toBe(revision);
    expect(writing().data.documents[0].title).toBe("Newer structure title");
    writing().onContentChange(newDocument.id, content("New chapter edit"));
    await vi.advanceTimersByTimeAsync(500);
    expect(api.saveDocument.mock.calls.at(-1)![0]).toMatchObject({ id: newDocument.id, content: content("New chapter edit") });
  });

  it("freezes project departure before flushing, releases it on failure and retains a later save", async () => {
    const { api, project } = fixture();
    await settle();
    writing().onContentChange(project.documents[0].id, content("Before departure"));
    render(App);
    const cancel = deferred<undefined>(); api.cancelCruise.mockReturnValue(cancel.promise);
    writing().onBack();
    expect(writing().closing).toBe(true);
    await settle();
    expect(api.saveDocument).toHaveBeenCalledOnce();
    const blocked = writing();
    blocked.onContentChange(project.documents[0].id, content("Rejected stale UI callback"));
    blocked.onTitleChange(project.documents[0].id, "Rejected title");
    cancel.reject(new Error("Synthetic departure failure"));
    await settle();
    expect(writing().closing).toBe(false);
    expect(writing().data.documents[0].content).toEqual(content("Before departure"));
    writing().onContentChange(project.documents[0].id, content("Continued writing"));
    await vi.advanceTimersByTimeAsync(500);
    expect(api.saveDocument.mock.calls.at(-1)![0].content).toEqual(content("Continued writing"));
  });

  it("ignores a chapter response after leaving and reopening the same project", async () => {
    const { api, store } = fixture();
    await settle();
    const response = deferred<ReturnType<MemoryStore["createDocument"]>>();
    api.createDocument.mockReturnValue(response.promise);
    writing().onCreateDocument(); await settle();
    const result = store.createDocument(api.createDocument.mock.calls[0][0]);
    writing().onBack(); await settle();
    const list = find<Parameters<typeof ProjectList>[0]>(render(App), ProjectList);
    await list.onOpen(result.project.id); await settle();
    const id = writing().active.id;
    response.resolve(result); await settle();
    expect(writing().active.id).toBe(id);
    expect(() => find(render(App), ErrorToast)).toThrow("Element not found");
    expect(writing().data.documents).toEqual(store.getProject(result.project.id).documents);
  });

  it("does not launch Stuck after cancellation while the App is flushing manuscript", async () => {
    const { api, project } = fixture(); await settle();
    const saved = deferred<SaveDocumentResult>(); api.saveDocument.mockReturnValue(saved.promise);
    writing().onContentChange(project.documents[0].id, content("Synthetic selected text"));
    render(App);
    writing().onSelection(project.documents[0].id, { from: 1, to: 10, quote: "Synthetic" });
    render(App); writing().stuck.setDifficulty("Synthetic difficulty");
    const running = writing().stuck.start();
    render(App); writing().stuck.discard();
    saved.resolve({ status: "saved", document: { ...project.documents[0], content: content("Synthetic selected text"), revision: project.documents[0].revision + 1 } });
    await running; await settle();
    expect(api.startStuck).not.toHaveBeenCalled();
    expect(writing().stuck.question).toBeNull();
  });

  it("restores a chapter without replacing current manuscript and title drafts", async () => {
    const { api, project, store } = fixture();
    const trashTarget = project.documents[1];
    store.moveDocumentToTrash({ projectId: project.project.id, documentId: trashTarget.id, expectedStructureRevision: project.project.structureRevision });
    await settle();
    const trashed = store.listTrashedDocuments(project.project.id)[0];
    api.listTrashedDocuments.mockResolvedValue([trashed] as never);
    writing().onOpenTrash(); await settle();
    const response = deferred<ProjectData & { recoveryDocumentIds: string[] }>();
    api.openProject.mockReturnValue(response.promise);
    find<Parameters<typeof TrashDialog>[0]>(render(App), TrashDialog).onRestoreDocument(trashed);
    await settle();
    const snapshot = store.getProject(project.project.id);
    writing().onContentChange(project.documents[0].id, content("Kept during restore"));
    render(App); writing().onTitleChange(project.documents[0].id, "Kept title"); render(App);
    response.resolve({ ...snapshot, recoveryDocumentIds: [] }); await settle();
    expect(writing().data.documents[0]).toMatchObject({ title: "Kept title", content: content("Kept during restore") });
    expect(writing().data.documents).toHaveLength(2);
  });
});

describe("Stuck save lifetime", () => {
  it("ignores a saved annotation arriving after changing project and does not clear a new session", async () => {
    fixture();
    const save = deferred<StuckSaveResult>();
    const draft: StuckDraft = { sessionId: "old-session", draftId: "old-draft", recognition: "Synthetic", draft: { text: "Synthetic note", anchor: { documentId: "old-document", revision: 1, from: 1, to: 2, quote: "S" } } };
    Object.assign(window.hobbes, { replyStuck: vi.fn(async () => draft), saveStuck: vi.fn(async () => save.promise) });
    const input = { projectId: "old", documentId: "old-document", selection: { from: 1, to: 2, quote: "S" },
      onStart: vi.fn(async () => ({ sessionId: "old-session", recognition: "Synthetic", question: "Question" })),
      onMemoryChanged: vi.fn(async () => undefined), onSaved: vi.fn() };
    const session = () => render(() => useStuckSession(input));
    session().setDifficulty("Difficulty"); await session().start(); session().setAnswer("Answer"); await session().reply();
    const pending = session().save();
    input.projectId = "new"; input.documentId = "new-document";
    session().setDifficulty("New difficulty");
    save.resolve({ annotation: { id: "old-annotation", documentId: "old-document" } } as StuckSaveResult);
    await pending;
    expect(input.onSaved).not.toHaveBeenCalled();
    expect(session().difficulty).toBe("New difficulty");
  });
});

describe("StoryInfo save lifetime", () => {
  it("keeps edits made during a save open and dirty against the submitted version", async () => {
    const store = new MemoryStore(); const project = store.createProject({ template: "single", projectTitle: "Synthetic" });
    const saved = deferred<ProjectData["storyInfo"]>();
    const input = { value: project.storyInfo, onSave: vi.fn(async () => saved.promise), onClose: vi.fn(), onDirtyChange: vi.fn() };
    const view = () => render(() => StoryInfoDialog(input));
    const change = (text: string) => (all(view(), "textarea")[0].props.onChange as (event: unknown) => void)({ target: { value: text } });
    change("Submitted description");
    const saveButton = all(view(), "button").at(-1)!;
    (saveButton.props.onClick as () => void)();
    change("New description typed while saving"); view();
    input.value = { ...input.value, description: "Submitted description", revision: input.value.revision + 1 };
    saved.resolve(input.value);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    view();
    expect(input.onClose).not.toHaveBeenCalled();
    expect(input.onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(all(view(), "textarea")[0].props.value).toBe("New description typed while saving");
  });
});
