import { useEffect, useMemo, useRef, useState } from "react";
import type { Annotation, AuthorTag, TrashedAnnotation } from "../../domain/annotation";
import { getDocumentText, type Document, type DocumentContent, type DocumentRecovery, type TrashedDocument } from "../../domain/document";
import type { ProjectData, ProjectSummary } from "../../domain/project";
import type { EditorPreferences } from "../../domain/preferences";
import { defaultEditorPreferences } from "../../domain/preferences";
import { countManuscriptWords } from "../../domain/wordCount";
import type { MemoryDirectorySnapshot } from "../../domain/memoryFiles";
import type { Selection } from "./editor/Editor";
import { ProjectList } from "./project/ProjectList";
import { RecoveryDialog } from "./recovery/RecoveryDialog";
import {
  DEFAULT_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  type SidebarTab
} from "./side/RightSidebar";
import { useStuckSession } from "./stuck/useStuckSession";
import { DocumentSaveQueue, type SaveStatus } from "./saveQueue";
import { StoryInfoDialog } from "./story/StoryInfoDialog";
import { TrashDialog } from "./trash/TrashDialog";
import { TrashConfirmDialog } from "./trash/TrashConfirmDialog";
import { WritingScreen } from "./writing/WritingScreen";

type Screen = "booting" | "project-list" | "opening-project" | "writing" | "switching-project";

export function App(): React.JSX.Element {
  const [screen, setScreen] = useState<Screen>("booting");
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [data, setData] = useState<ProjectData | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>("hobbes");
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const [focusedAnnotationId, setFocusedAnnotationId] = useState<string | null>(null);
  const [annotationPositions, setAnnotationPositions] = useState<Record<string, Record<string, number>>>({});
  const [saveStates, setSaveStates] = useState<Record<string, SaveStatus>>({});
  const [wordCounts, setWordCounts] = useState<Record<string, number>>({});
  const [preferences, setPreferences] = useState<EditorPreferences>(defaultEditorPreferences());
  const [error, setError] = useState<string | null>(null);
  const [storyOpen, setStoryOpen] = useState(false);
  const [recovery, setRecovery] = useState<{ value: DocumentRecovery; document: Document } | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashedDocuments, setTrashedDocuments] = useState<TrashedDocument[]>([]);
  const [trashedAnnotations, setTrashedAnnotations] = useState<TrashedAnnotation[]>([]);
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null);
  const [trashConfirm, setTrashConfirm] = useState<
    { kind: "document"; document: Document } | { kind: "annotation"; id: string } | null
  >(null);
  const [trashConfirmBusy, setTrashConfirmBusy] = useState(false);
  const openingToken = useRef(0);
  const saves = useRef<DocumentSaveQueue | null>(null);
  const storyDirty = useRef(false);
  const closePending = useRef(false);
  const preferenceRequest = useRef(0);
  const lastSidebarWidth = useRef(sidebarWidth);

  const openSidebar = (tab: SidebarTab, annotationId: string | null = null): void => {
    setSidebarTab(tab);
    setFocusedAnnotationId(annotationId);
    if (sidebarWidth < MIN_SIDEBAR_WIDTH) setSidebarWidth(lastSidebarWidth.current);
    setSidebarOpen(true);
  };
  const closeSidebar = (): void => {
    if (sidebarWidth >= MIN_SIDEBAR_WIDTH) lastSidebarWidth.current = sidebarWidth;
    setSidebarOpen(false);
  };
  const resizeSidebar = (width: number): void => {
    setSidebarWidth(width);
    if (width >= MIN_SIDEBAR_WIDTH) lastSidebarWidth.current = width;
  };

  const makeQueue = (): DocumentSaveQueue => new DocumentSaveQueue(
    (input) => window.hobbes.saveDocument(input),
    (saved, latestContent) => setData((current) => current ? {
      ...current,
      documents: current.documents.map((item) => item.id === saved.id ? {
        ...item,
        content: latestContent,
        revision: saved.revision,
        updatedAt: saved.updatedAt
      } : item)
    } : current),
    (id, status) => setSaveStates((current) => ({ ...current, [id]: status })),
    500,
    (value, document) => setRecovery({ value, document })
  );

  const applyProject = (project: ProjectData): void => {
    const recoveryToken = ++openingToken.current;
    saves.current?.dispose();
    const queue = makeQueue();
    project.documents.forEach((document) => queue.track(document));
    saves.current = queue;
    setRecovery(null);
    setSaveStates({});
    setWordCounts(Object.fromEntries(project.documents.map((document) => [
      document.id,
      countManuscriptWords(getDocumentText(document.content))
    ])));
    setData(project);
    setActiveId(project.documents[0]?.id ?? null);
    setSelection(null);
    setFocusedAnnotationId(null);
    setAnnotationPositions({});
    setSidebarOpen(false);
    setTrashOpen(false);
    setTrashedDocuments([]);
    setTrashedAnnotations([]);
    setTrashBusyId(null);
    setTrashConfirm(null);
    setTrashConfirmBusy(false);
    setScreen("writing");
    void Promise.all(project.documents.map(async (document) => ({
      document,
      recovery: await window.hobbes.getDocumentRecovery({ projectId: project.project.id, documentId: document.id })
    }))).then((items) => {
      const found = items.find((item) => item.recovery);
      if (recoveryToken === openingToken.current && found?.recovery) setRecovery({ value: found.recovery, document: found.document });
    }).catch(() => undefined);
  };

  const openProject = async (projectId: string): Promise<void> => {
    const token = ++openingToken.current;
    setScreen(data ? "switching-project" : "opening-project");
    setError(null);
    try {
      await saves.current?.flushAll();
      const project = await window.hobbes.openProject({ projectId });
      if (token === openingToken.current) applyProject(project);
    } catch (cause) {
      if (token !== openingToken.current) return;
      setError(message(cause, "无法打开项目"));
      setScreen(data ? "writing" : "project-list");
    }
  };

  useEffect(() => {
    let cancelled = false;
    void Promise.all([window.hobbes.listProjects(), window.hobbes.lastOpenedProject(), window.hobbes.getEditorPreferences()]).then(async ([items, lastOpened, prefs]) => {
      if (cancelled) return;
      setProjects(items);
      setPreferences(prefs);
      if (lastOpened && items.some((project) => project.id === lastOpened)) {
        const project = await window.hobbes.openProject({ projectId: lastOpened });
        if (!cancelled) applyProject(project);
      } else {
        setScreen("project-list");
      }
    }).catch((cause) => {
      if (!cancelled) { setError(message(cause, "启动失败")); setScreen("project-list"); }
    });
    const stop = window.hobbes.onCloseRequested(() => {
      if (storyDirty.current) {
        closePending.current = true;
        setStoryOpen(true);
        setError("请先保存故事信息，或在面板中明确放弃修改。");
        return;
      }
      const flushing = saves.current?.flushAll() ?? Promise.resolve();
      void flushing.then(() => window.hobbes.closeReady()).catch((cause) => setError(message(cause, "正文保存失败，窗口仍保持打开。")));
    });
    return () => { cancelled = true; stop(); saves.current?.dispose(); };
  }, []);

  const active = data?.documents.find((document) => document.id === activeId) ?? null;
  const documentIds = data?.documents.map((document) => document.id).join("|") ?? "";
  const annotations = useMemo(() => data?.annotations.filter((item) => item.documentId === activeId) ?? [], [activeId, data?.annotations]);
  const counts = useMemo(() => {
    if (!data) return { active: 0, total: 0 };
    return {
      active: activeId ? wordCounts[activeId] ?? 0 : 0,
      total: data.documents.reduce((sum, document) => sum + (wordCounts[document.id] ?? 0), 0)
    };
  }, [activeId, data, wordCounts]);
  const updateMemory = (memory: MemoryDirectorySnapshot): void => setData((current) => current ? { ...current, memory } : current);

  const stuck = useStuckSession({
    projectId: data?.project.id ?? null,
    documentId: active?.id ?? null,
    selection,
    onStart: async (documentId, currentSelection, difficulty, requestId, sessionId) => {
      if (!saves.current) throw new Error("Save queue unavailable");
      await saves.current.flush(documentId);
      return window.hobbes.startStuck({ documentId, requestId, sessionId, difficulty, ...currentSelection });
    },
    onMemoryChanged: async () => {
      if (!data) return;
      updateMemory(await window.hobbes.getMemory({ projectId: data.project.id }));
    },
    onSaved: (result) => {
      setData((current) => current ? {
        ...current,
        annotations: [...current.annotations, result.annotation]
      } : current);
      setActiveId(result.annotation.documentId);
      openSidebar("annotations", result.annotation.id);
    }
  });

  useEffect(() => {
    if (sidebarWidth >= MIN_SIDEBAR_WIDTH) localStorage.setItem("hobbes.sidebar.width", String(sidebarWidth));
  }, [sidebarWidth]);

  useEffect(() => {
    if (data?.project.manuscriptMode !== "chapters") return;
    const updateActiveChapter = (): void => {
      const sections = data.documents
        .map((document) => ({ document, element: window.document.getElementById(`document-${document.id}`) }))
        .filter((item): item is { document: Document; element: HTMLElement } => item.element !== null);
      if (sections.length === 0) return;
      const threshold = window.innerHeight * 0.3;
      const visible = sections.reduce((current, candidate) =>
        candidate.element.getBoundingClientRect().top <= threshold ? candidate : current
      , sections[0]);
      setActiveId((current) => {
        if (current === visible.document.id) return current;
        setSelection(null);
        return visible.document.id;
      });
    };
    updateActiveChapter();
    window.addEventListener("scroll", updateActiveChapter, { passive: true });
    window.addEventListener("resize", updateActiveChapter);
    return () => {
      window.removeEventListener("scroll", updateActiveChapter);
      window.removeEventListener("resize", updateActiveChapter);
    };
  }, [documentIds, data?.project.manuscriptMode]);

  if (screen === "booting" || screen === "opening-project") return <main className="loading">正在打开项目…</main>;
  if (screen === "project-list" || !data || !active) return <ProjectList projects={projects} error={error} onOpen={openProject} onCreate={async (template, title) => {
    const created = await window.hobbes.createProject({ template, projectTitle: title || undefined });
    setProjects(await window.hobbes.listProjects());
    applyProject(created);
  }} />;

  const queue = saves.current;
  const saveStatus = saveStates[active.id] ?? { state: "saved" as const };
  const saveLabel = saveStatus.state === "saving" ? "保存中" : saveStatus.state === "error"
    ? saveStatus.error?.includes("revision conflict") ? "保存冲突" : "保存失败" : "已保存";
  const saveDocumentNow = async (documentId: string): Promise<void> => { if (!queue) throw new Error("Save queue unavailable"); await queue.flush(documentId); };
  const saveNow = async (): Promise<void> => saveDocumentNow(active.id);
  const returnToProjects = async (): Promise<void> => {
    await queue?.flushAll();
    openingToken.current += 1;
    closeSidebar();
    setProjects(await window.hobbes.listProjects());
    setScreen("project-list");
  };
  const changeContent = (documentId: string, content: DocumentContent): void => {
    setActiveId(documentId);
    setWordCounts((current) => ({ ...current, [documentId]: countManuscriptWords(getDocumentText(content)) }));
    setData((current) => current ? { ...current, documents: current.documents.map((item) => item.id === documentId ? { ...item, content } : item) } : current);
    queue?.change(documentId, content);
  };
  const addAnnotation = (annotation: Annotation): void => setData((current) => current ? { ...current, annotations: [...current.annotations, annotation] } : current);
  return <WritingScreen
    data={data}
    active={active}
    annotations={annotations}
    counts={counts}
    saveStatus={saveStatus}
    saveLabel={saveLabel}
    preferences={preferences}
    sidebarOpen={sidebarOpen}
    sidebarTab={sidebarTab}
    sidebarWidth={sidebarWidth}
    focusedAnnotationId={focusedAnnotationId}
    annotationPositions={annotationPositions}
    stuck={stuck}
    recoveryKey={(document) => `${document.id}:${recovery?.value.documentId === document.id ? recovery.value.updatedAt : "current"}`}
    onBack={() => void returnToProjects().catch((cause) => setError(message(cause, "无法离开当前项目")))}
    onSelectDocument={(document) => {
        if (document.id === activeId) return;
        void queue?.flush(active.id).then(() => {
          setActiveId(document.id);
          setSelection(null);
          window.document.getElementById(`document-${document.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
        }).catch(() => undefined);
    }}
    onCreateDocument={() => void saveNow().then(async () => {
      const result = await window.hobbes.createDocument({ projectId: data.project.id, afterDocumentId: active.id, expectedStructureRevision: data.project.structureRevision });
      const created = result.documents.find((document) => !data.documents.some((old) => old.id === document.id));
      result.documents.forEach((document) => queue?.track(document));
      setWordCounts((current) => Object.fromEntries(result.documents.map((document) => [
        document.id,
        current[document.id] ?? countManuscriptWords(getDocumentText(document.content))
      ])));
      setData((current) => current ? { ...current, project: result.project, documents: result.documents } : current);
      if (created) {
        setActiveId(created.id);
        setSelection(null);
        requestAnimationFrame(() => window.document.getElementById(`document-${created.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
      }
    }).catch((cause) => setError(message(cause, "无法新建章节")))}
    onTrashDocument={(document) => setTrashConfirm({ kind: "document", document })}
    onOpenTrash={() => void openTrash()}
    onOpenStory={() => setStoryOpen(true)}
    onOpenSidebar={(tab) => openSidebar(tab)}
    onSelectSidebar={(tab) => { setSidebarTab(tab); if (tab !== "annotations") setFocusedAnnotationId(null); }}
    onCloseSidebar={closeSidebar}
    onResizeSidebar={resizeSidebar}
    onPreferenceChange={(value) => void updatePreference(value)}
    onActivate={(documentId) => { setActiveId(documentId); setSelection(null); }}
    onContentChange={changeContent}
    onTitleChange={(documentId, title) => {
      setActiveId(documentId);
      setData((current) => current ? {
        ...current,
        documents: current.documents.map((item) => item.id === documentId ? { ...item, title } : item)
      } : current);
    }}
    onTitleBlur={(documentId, title) => void window.hobbes.renameDocument({
      projectId: data.project.id,
      documentId,
      title,
      expectedStructureRevision: data.project.structureRevision
    }).then((result) => setData((current) => current ? {
      ...current, project: result.project, documents: result.documents
    } : current)).catch((cause) => setError(message(cause, "无法重命名")))}
    onSelection={(documentId, nextSelection) => {
      setActiveId(documentId);
      setSelection(nextSelection);
    }}
    onSaveTag={async (documentId, text, currentSelection) => {
      await saveDocumentNow(documentId);
      const tag: AuthorTag = await window.hobbes.addTag({ documentId, text, selection: currentSelection });
      addAnnotation(tag);
      setActiveId(documentId);
      openSidebar("annotations", tag.id);
    }}
    onOpenAnnotation={(documentId, id) => {
      setActiveId(documentId);
      setSelection(null);
      openSidebar("annotations", id);
    }}
    onAnnotationPositions={(documentId, positions) => setAnnotationPositions((current) => {
      const previous = current[documentId];
      const keys = Object.keys(positions);
      if (previous && keys.length === Object.keys(previous).length && keys.every((key) => previous[key] === positions[key])) return current;
      return { ...current, [documentId]: positions };
    })}
    onDeleteAnnotation={async (id) => {
      setTrashConfirm({ kind: "annotation", id });
    }}
    onMemoryChange={updateMemory}
  >
    {storyOpen && <StoryInfoDialog value={data.storyInfo} onDirtyChange={(dirty) => { storyDirty.current = dirty; }} onClose={() => {
      storyDirty.current = false;
      setStoryOpen(false);
      if (closePending.current) {
        closePending.current = false;
        const flushing = saves.current?.flushAll() ?? Promise.resolve();
        void flushing.then(() => window.hobbes.closeReady()).catch((cause) => setError(message(cause, "正文保存失败，窗口仍保持打开。")));
      }
    }} onSave={async (title, description) => {
      const storyInfo = await window.hobbes.updateStoryInfo({ projectId: data.project.id, title, description, expectedRevision: data.storyInfo.revision });
      setData((current) => current ? { ...current, storyInfo } : current);
      setProjects(await window.hobbes.listProjects());
      return storyInfo;
    }} />}
    {recovery && <RecoveryDialog onResolve={(action) => void resolveRecovery(action)} />}
    {trashOpen && <TrashDialog
      documents={trashedDocuments}
      annotations={trashedAnnotations}
      busyId={trashBusyId}
      onClose={() => setTrashOpen(false)}
      onRestoreDocument={(document) => void restoreDocument(document)}
      onRestoreAnnotation={(annotation) => void restoreAnnotation(annotation)}
    />}
    {trashConfirm && <TrashConfirmDialog
      title={trashConfirm.kind === "document"
        ? `将“${trashConfirm.document.title || "未命名章节"}”移到废稿箱？`
        : "将这条批注移到废稿箱？"}
      description={trashConfirm.kind === "document"
        ? "正文和批注会保留，但不会计入全文字数，也不会发送给 Hobbes。之后可以从废稿箱恢复。"
        : "批注内容和原文位置会保留，之后可以从废稿箱恢复。"}
      busy={trashConfirmBusy}
      onCancel={() => setTrashConfirm(null)}
      onConfirm={() => void confirmTrash()}
    />}
    {error && <button className="error-toast" onClick={() => setError(null)}>{error}</button>}
  </WritingScreen>;

  async function updatePreference(value: EditorPreferences): Promise<void> {
    const request = ++preferenceRequest.current;
    setPreferences(value);
    try {
      const saved = await window.hobbes.updateEditorPreferences(value);
      if (request === preferenceRequest.current) setPreferences(saved);
    } catch (cause) {
      if (request === preferenceRequest.current) {
        setPreferences(await window.hobbes.getEditorPreferences());
        setError(message(cause, "无法更新显示设置"));
      }
    }
  }
  async function resolveRecovery(action: "use-recovery" | "discard-recovery"): Promise<void> {
    if (!recovery) return;
    const document = await window.hobbes.resolveDocumentRecovery({ projectId: data!.project.id, documentId: recovery.value.documentId, action, expectedRevision: recovery.document.revision });
    setData((current) => current ? { ...current, documents: current.documents.map((item) => item.id === document.id ? document : item) } : current);
    setWordCounts((current) => ({ ...current, [document.id]: countManuscriptWords(getDocumentText(document.content)) }));
    saves.current?.track(document);
    setRecovery(null);
  }
  async function openTrash(): Promise<void> {
    try {
      const [documents, annotations] = await Promise.all([
        window.hobbes.listTrashedDocuments({ projectId: data!.project.id }),
        window.hobbes.listTrashedTags({ projectId: data!.project.id })
      ]);
      setTrashedDocuments(documents);
      setTrashedAnnotations(annotations);
      setTrashOpen(true);
    } catch (cause) {
      setError(message(cause, "无法打开废稿箱"));
    }
  }
  async function moveDocumentToTrash(document: Document): Promise<void> {
    if (!data || data.project.manuscriptMode !== "chapters" || data.documents.length <= 1) return;
    try {
      await saves.current?.flushAll();
      const previousIndex = data.documents.findIndex((item) => item.id === document.id);
      const result = await window.hobbes.moveDocumentToTrash({
        projectId: data.project.id,
        documentId: document.id,
        expectedStructureRevision: data.project.structureRevision
      });
      stuck.discard();
      setData((current) => current ? {
        ...current,
        project: result.project,
        documents: result.documents,
        annotations: current.annotations.filter((annotation) => annotation.documentId !== document.id)
      } : current);
      if (document.id === activeId) {
        const next = result.documents[Math.min(Math.max(previousIndex, 0), result.documents.length - 1)];
        setActiveId(next?.id ?? null);
        setSelection(null);
      }
      setFocusedAnnotationId(null);
      setAnnotationPositions((current) => {
        const next = { ...current };
        delete next[document.id];
        return next;
      });
    } catch (cause) {
      setError(message(cause, "无法将章节移到废稿箱"));
    }
  }
  async function moveAnnotationToTrash(id: string): Promise<void> {
    if (!data) return;
    try {
      await window.hobbes.deleteTag({ projectId: data.project.id, id });
      stuck.discard();
      setData((current) => current ? { ...current, annotations: current.annotations.filter((item) => item.id !== id) } : current);
      if (focusedAnnotationId === id) setFocusedAnnotationId(null);
    } catch (cause) {
      setError(message(cause, "无法将批注移到废稿箱"));
    }
  }
  async function confirmTrash(): Promise<void> {
    if (!trashConfirm || trashConfirmBusy) return;
    const pending = trashConfirm;
    setTrashConfirmBusy(true);
    try {
      if (pending.kind === "document") await moveDocumentToTrash(pending.document);
      else await moveAnnotationToTrash(pending.id);
      setTrashConfirm(null);
    } finally {
      setTrashConfirmBusy(false);
    }
  }
  async function restoreDocument(document: TrashedDocument): Promise<void> {
    if (!data) return;
    setTrashBusyId(document.id);
    try {
      await saves.current?.flushAll();
      await window.hobbes.restoreDocument({
        projectId: data.project.id,
        documentId: document.id,
        expectedStructureRevision: data.project.structureRevision
      });
      const refreshed = await window.hobbes.openProject({ projectId: data.project.id });
      const restored = refreshed.documents.find((item) => item.id === document.id);
      if (restored) saves.current?.track(restored);
      setData(refreshed);
      setWordCounts(Object.fromEntries(refreshed.documents.map((item) => [
        item.id, countManuscriptWords(getDocumentText(item.content))
      ])));
      setActiveId(document.id);
      setSelection(null);
      setFocusedAnnotationId(null);
      setTrashedDocuments((current) => current.filter((item) => item.id !== document.id));
      requestAnimationFrame(() => window.document.getElementById(`document-${document.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
    } catch (cause) {
      setError(message(cause, "无法恢复章节"));
    } finally {
      setTrashBusyId(null);
    }
  }
  async function restoreAnnotation(annotation: TrashedAnnotation): Promise<void> {
    if (!data) return;
    setTrashBusyId(annotation.id);
    try {
      const restored = await window.hobbes.restoreTag({ projectId: data.project.id, id: annotation.id });
      setData((current) => current ? { ...current, annotations: [...current.annotations, restored] } : current);
      setTrashedAnnotations((current) => current.filter((item) => item.id !== annotation.id));
    } catch (cause) {
      setError(message(cause, "无法恢复批注；如果原章节也在废稿箱，请先恢复章节。"));
    } finally {
      setTrashBusyId(null);
    }
  }
}

function message(cause: unknown, fallback: string): string { return cause instanceof Error ? cause.message : fallback; }

function readSidebarWidth(): number {
  const stored = Number(localStorage.getItem("hobbes.sidebar.width"));
  return Number.isFinite(stored) && stored >= MIN_SIDEBAR_WIDTH ? stored : DEFAULT_SIDEBAR_WIDTH;
}
