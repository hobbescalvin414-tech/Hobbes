import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Annotation, AuthorTag, TrashedAnnotation } from "../../domain/annotation";
import { getDocumentText, type Document, type DocumentContent, type TrashedDocument } from "../../domain/document";
import type { ProjectData, ProjectStructureResult, ProjectSummary } from "../../domain/project";
import type { EditorPreferences } from "../../domain/preferences";
import { defaultEditorPreferences } from "../../domain/preferences";
import { countManuscriptWords } from "../../domain/wordCount";
import type { CruiseDisclosure, CruiseMode, CruiseSettings, CruiseStatusView } from "../../domain/cruise";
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
import { useStorySession } from "./story/useStorySession";
import { TrashDialog } from "./trash/TrashDialog";
import { TrashConfirmDialog } from "./trash/TrashConfirmDialog";
import { WritingScreen } from "./writing/WritingScreen";
import { CruiseConsentDialog } from "./cruise/CruiseConsentDialog";
import { CruiseIntervalDialog } from "./cruise/CruiseIntervalDialog";
import { ExportDialog } from "./export/ExportDialog";
import { ReviewPanel } from "./review/ReviewPanel";
import { useReviewSession } from "./review/useReviewSession";
import { DeveloperPanel } from "./developer/DeveloperPanel";
import { MemoryRefresh } from "./memory/MemoryRefresh";
import { ModelSettingsPanel, type ModelSettingsClose } from "./settings/ModelSettingsPanel";
import { ErrorToast } from "./ErrorToast";
import { cruiseErrorMessage } from "./cruise/cruiseError";

type Screen = "booting" | "project-list" | "opening-project" | "writing" | "switching-project";

async function openWithRecoveries(projectId: string) {
  const project = await window.hobbes.openProject({ projectId });
  const pending = await Promise.all(project.documents.map(async (document) =>
    await window.hobbes.getDocumentRecovery({ projectId, documentId: document.id }) ? [document] : []
  ));
  return { project, recoveries: pending.flat() };
}

export function App(): React.JSX.Element {
  const [screen, setScreen] = useState<Screen>("booting");
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [data, setData] = useState<ProjectData | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>("tools");
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const [focusedAnnotationId, setFocusedAnnotationId] = useState<string | null>(null);
  const [annotationPositions, setAnnotationPositions] = useState<Record<string, Record<string, number>>>({});
  const [titleSave, setTitleSave] = useState<SaveStatus>({ state: "saved" });
  const [saveStates, setSaveStates] = useState<Record<string, SaveStatus>>({});
  const [wordCounts, setWordCounts] = useState<Record<string, number>>({});
  const [preferences, setPreferences] = useState<EditorPreferences>(defaultEditorPreferences());
  const [error, setError] = useState<string | null>(null);
  const [cruiseError, setCruiseError] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false);
  const modelCloseGuard = useRef<ModelSettingsClose | null>(null);
  const modelCruiseRequest = useRef(0);
  const registerModelClose = useCallback((close: ModelSettingsClose | null) => { modelCloseGuard.current = close; }, []);
  const [storyOpen, setStoryOpen] = useState(false);
  const [recoveries, setRecoveries] = useState<Document[]>([]);
  const recovery = recoveries[0];
  const [resolving, setResolving] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashedDocuments, setTrashedDocuments] = useState<TrashedDocument[]>([]);
  const [trashedAnnotations, setTrashedAnnotations] = useState<TrashedAnnotation[]>([]);
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null);
  const [trashConfirm, setTrashConfirm] = useState<
    { kind: "document"; document: Document } | { kind: "annotation"; id: string } | null
  >(null);
  const [trashConfirmBusy, setTrashConfirmBusy] = useState(false);
  const [cruiseSettings, setCruiseSettings] = useState<CruiseSettings | null>(null);
  const [cruiseStatus, setCruiseStatus] = useState<CruiseStatusView | null>(null);
  const [cruiseDisclosure, setCruiseDisclosure] = useState<CruiseDisclosure | null>(null);
  const [cruiseConsentOpen, setCruiseConsentOpen] = useState(false);
  const [cruiseIntervalOpen, setCruiseIntervalOpen] = useState(false);
  const [cruiseBusy, setCruiseBusy] = useState(false);
  const [developerAvailable, setDeveloperAvailable] = useState(false);
  const [developerOpen, setDeveloperOpen] = useState(false);
  const openingToken = useRef(0);
  const projectTransition = useRef(false);
  const saves = useRef<DocumentSaveQueue | null>(null);
  const dataRef = useRef<ProjectData | null>(null);
  const pendingTitles = useRef(new Map<string, { projectId: string; documentId: string; title: string }>());
  const titleFlush = useRef<Promise<void> | null>(null);
  const storyDirty = useRef(false);
  const closePending = useRef(false);
  const quitAfterSave = useRef(false);
  const closeInFlight = useRef(false);
  const [closing, setClosing] = useState(false);
  const preferenceRequest = useRef(0);
  const lastSidebarWidth = useRef(sidebarWidth);
  const memoryRefresh = useRef<MemoryRefresh | null>(null);
  dataRef.current = data;

  const trackMemory = (projectId: string): void => {
    memoryRefresh.current?.dispose();
    memoryRefresh.current = new MemoryRefresh(
      projectId,
      () => window.hobbes.getMemory({ projectId }),
      (memory) => window.hobbes.clearMemory({
        projectId,
        expectedGeneration: memory.generation,
        expectedFiles: memory.files.map(({ path, revision }) => ({ path, revision }))
      }),
      (memory, isCurrent) => setData((current) => isCurrent() && current?.project.id === projectId
        ? { ...current, memory } : current)
    );
  };

  const receiveCruiseStatus = (status: CruiseStatusView): void => {
    if (dataRef.current?.project.id !== status.projectId) return;
    setCruiseStatus(status);
    void memoryRefresh.current?.cruiseCompleted(status).catch(() => undefined);
  };

  const refreshModelCruise = useCallback((): void => {
    const request = ++modelCruiseRequest.current;
    setCruiseError(null);
    const projectId = dataRef.current?.project.id;
    const token = openingToken.current;
    if (!projectId) return;
    setCruiseConsentOpen(false);
    void Promise.all([
      window.hobbes.getCruiseSettings({ projectId }),
      window.hobbes.getCruiseStatus({ projectId })
    ]).then(([result, status]) => {
      if (request !== modelCruiseRequest.current || openingToken.current !== token || dataRef.current?.project.id !== projectId) return;
      setCruiseSettings(result.settings);
      setCruiseDisclosure(result.disclosure);
      setCruiseStatus(status);
    }).catch(() => undefined);
  }, []);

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
    (_value, document) => setRecoveries((items) => [...items, document])
  );

  const applyProject = (project: ProjectData, pending: Document[] = []): void => {
    setCruiseError(null);
    const token = ++openingToken.current;
    trackMemory(project.project.id);
    saves.current?.dispose();
    const queue = makeQueue();
    project.documents.forEach((document) => queue.track(document));
    saves.current = queue;
    dataRef.current = project;
    pendingTitles.current.clear();
    setRecoveries(pending);
    setResolving(false);
    setRecoveryError(null);
    setSaveStates({});
    setTitleSave({ state: "saved" });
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
    setSidebarTab("tools");
    setTrashOpen(false);
    setTrashedDocuments([]);
    setTrashedAnnotations([]);
    setTrashBusyId(null);
    setTrashConfirm(null);
    setTrashConfirmBusy(false);
    setCruiseSettings(null);
    setCruiseStatus(null);
    setCruiseConsentOpen(false);
    setCruiseIntervalOpen(false);
    setDeveloperOpen(false);
    setExportOpen(false);
    setScreen("writing");
    void Promise.all([
      window.hobbes.getCruiseSettings({ projectId: project.project.id }),
      window.hobbes.getCruiseStatus({ projectId: project.project.id })
    ]).then(([result, status]) => {
      if (!isCurrentProject(project.project.id, token)) return;
      setCruiseSettings(result.settings);
      setCruiseDisclosure(result.disclosure);
      receiveCruiseStatus(status);
    }).catch(() => undefined);
  };

  const openProject = async (projectId: string): Promise<void> => {
    if (projectTransition.current) return;
    projectTransition.current = true;
    const token = ++openingToken.current;
    memoryRefresh.current?.dispose();
    setScreen(data ? "switching-project" : "opening-project");
    setError(null);
    try {
      await flushManuscript();
      const { project, recoveries } = await openWithRecoveries(projectId);
      if (token === openingToken.current) applyProject(project, recoveries);
    } catch (cause) {
      if (token !== openingToken.current) return;
      if (dataRef.current) {
        trackMemory(dataRef.current.project.id);
        void memoryRefresh.current?.refresh().catch(() => undefined);
      }
      setError(message(cause, "无法打开项目"));
      setScreen(data ? "writing" : "project-list");
    } finally {
      projectTransition.current = false;
    }
  };

  useEffect(() => {
    let cancelled = false;
    void Promise.all([window.hobbes.listProjects(), window.hobbes.lastOpenedProject(), window.hobbes.getEditorPreferences(), window.hobbes.getDeveloperLog({})]).then(async ([items, lastOpened, prefs, developer]) => {
      if (cancelled) return;
      setProjects(items);
      setPreferences(prefs);
      setDeveloperAvailable(developer.available);
      if (lastOpened && items.some((project) => project.id === lastOpened)) {
        const { project, recoveries } = await openWithRecoveries(lastOpened);
        if (!cancelled) applyProject(project, recoveries);
      } else {
        setScreen("project-list");
      }
    }).catch((cause) => {
      if (!cancelled) { setError(message(cause, "启动失败")); setScreen("project-list"); }
    });
    const stop = window.hobbes.onCloseRequested(() => requestClose());
    const stopCruise = window.hobbes.onCruiseStatus(receiveCruiseStatus);
    return () => { cancelled = true; stop(); stopCruise(); saves.current?.dispose(); memoryRefresh.current?.dispose(); };
  }, []);

  useEffect(() => {
    if (screen === "writing" && sidebarOpen && sidebarTab === "memory") {
      void memoryRefresh.current?.refresh().catch(() => undefined);
    }
  }, [screen, sidebarOpen, sidebarTab, data?.project.id]);

  const active = data?.documents.find((document) => document.id === activeId) ?? null;
  const documentIds = data?.documents.map((document) => document.id).join("|") ?? "";
  const annotations = useMemo(() => data?.annotations.filter((item) => item.documentId === activeId) ?? [], [activeId, data?.annotations]);
  const counts = useMemo(() => {
    if (!data) return { active: 0, total: 0, selected: 0 };
    return {
      selected: selection ? countManuscriptWords(selection.quote) : 0,
      active: activeId ? wordCounts[activeId] ?? 0 : 0,
      total: data.documents.reduce((sum, document) => sum + (wordCounts[document.id] ?? 0), 0)
    };
  }, [activeId, data, wordCounts, selection]);
  const openedMemory = memoryRefresh.current;
  const refreshMemory = () => { void openedMemory?.refresh().catch(() => undefined); };
  const story = useStorySession(
    screen === "writing" ? data : null,
    sidebarOpen ? sidebarTab : null,
    cruiseStatus?.lastCompletedAt,
    flushForReading,
    refreshMemory,
    setError
  );

  const stuck = useStuckSession({
    projectId: data?.project.id ?? null,
    documentId: active?.id ?? null,
    selection,
    onStart: async (documentId, currentSelection, difficulty, requestId, sessionId, signal) => {
      if (!saves.current) throw new Error("Save queue unavailable");
      const projectId = dataRef.current?.project.id;
      if (!projectId) throw new Error("Project not found");
      await flushForReading(projectId);
      if (signal.aborted) throw new Error("Stuck cancelled");
      return window.hobbes.startStuck({ documentId, requestId, sessionId, difficulty, ...currentSelection });
    },
    onMemoryChanged: async () => {
      await openedMemory?.refresh();
    },
    onSaved: (result) => {
      if (dataRef.current?.project.id !== data?.project.id || projectTransition.current) return;
      setData((current) => current ? {
        ...current,
        annotations: [...current.annotations, result.annotation]
      } : current);
      setActiveId(result.annotation.documentId);
      openSidebar("annotations", result.annotation.id);
    }
  });

  const review = useReviewSession({
    projectId: screen === "writing" ? data?.project.id ?? null : null,
    manuscriptMode: data?.project.manuscriptMode ?? "single",
    documents: data?.documents ?? [],
    currentDocumentId: activeId,
    structureRevision: data?.project.structureRevision ?? 0,
    storyInfoRevision: data?.storyInfo.revision ?? 0,
    onStart: async (input, requestId, signal) => {
      await flushForReading(input.projectId);
      if (signal.aborted) throw new Error("Review cancelled");
      return window.hobbes.startReview({ ...input, requestId }).finally(refreshMemory);
    },
    onCancel: (requestId) => window.hobbes.cancelReview({ requestId }),
    onList: (projectId) => window.hobbes.listReviewReports({ projectId }),
    onSave: (projectId, sessionId) => window.hobbes.saveReviewReport({ projectId, sessionId }),
    onRemove: (projectId, id) => window.hobbes.deleteReviewReport({ projectId, id }),
    subscribeActivity: window.hobbes.onReviewActivity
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
      const bottom = window.scrollY > 0 && window.innerHeight + window.scrollY >= window.document.documentElement.scrollHeight - 2;
      const threshold = bottom ? window.innerHeight : window.innerHeight * 0.3;
      const visible = sections.reduce((current, candidate) =>
        candidate.element.getBoundingClientRect().top <= threshold ? candidate : current
      , sections[0]);
      const focused = window.document.activeElement?.closest(".chapter-section");
      if (focused && !window.getSelection()?.isCollapsed && focused.getBoundingClientRect().bottom > 0) return;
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

  const modelSettingsPanel = modelSettingsOpen ? <ModelSettingsPanel api={window.hobbes} onChanged={refreshModelCruise} registerClose={registerModelClose} onClose={() => setModelSettingsOpen(false)} /> : null;

  if (screen === "booting" || screen === "opening-project") return <>{modelSettingsPanel}<main className="loading">正在打开项目…</main></>;
  if (screen === "project-list" || !data || !active) return <>{modelSettingsPanel}<ProjectList onModelSettings={() => setModelSettingsOpen(true)} projects={projects} error={error} onOpen={openProject} onCreate={async (template, title, importId) => {
    if (projectTransition.current) return;
    projectTransition.current = true;
    const token = ++openingToken.current;
    setScreen("opening-project");
    setError(null);
    try {
      const created = await window.hobbes.createProject({ template, projectTitle: title || undefined, importId });
      const projects = await window.hobbes.listProjects();
      if (token !== openingToken.current) return;
      setProjects(projects);
      applyProject(created);
    } catch (cause) {
      if (token !== openingToken.current) return;
      setError(message(cause, "无法创建项目"));
      setScreen("project-list");
    } finally {
      projectTransition.current = false;
    }
  }} /></>;

  const queue = saves.current;
  const statuses = [titleSave, ...Object.values(saveStates)];
  const saveStatus = statuses.find(({ state }) => state === "error")
    ?? statuses.find(({ state }) => state === "saving") ?? titleSave;
  const saveLabel = saveStatus.state === "saving" ? "保存中" : saveStatus.state === "error"
    ? saveStatus.error?.includes("revision conflict") ? "保存冲突" : "保存失败" : "已保存";
  const saveDocumentNow = async (documentId: string): Promise<void> => { if (!queue) throw new Error("Save queue unavailable"); await queue.flush(documentId); };
  const returnToProjects = async (): Promise<void> => {
    if (projectTransition.current) return;
    projectTransition.current = true;
    openingToken.current += 1;
    setScreen("switching-project");
    try {
      await flushManuscript();
      await window.hobbes.cancelCruise({ projectId: data.project.id });
      setProjects(await window.hobbes.listProjects());
      stuck.discard();
      closeSidebar();
      memoryRefresh.current?.dispose();
      setScreen("project-list");
    } catch (cause) {
      setScreen("writing");
      const report = recovery ? setRecoveryError : setError;
      report(message(cause, "无法离开当前项目"));
    } finally {
      projectTransition.current = false;
    }
  };
  const changeContent = (documentId: string, content: DocumentContent): void => {
    if (recovery || projectTransition.current || closeInFlight.current) return;
    setActiveId(documentId);
    setWordCounts((current) => ({ ...current, [documentId]: countManuscriptWords(getDocumentText(content)) }));
    setData((current) => current ? { ...current, documents: current.documents.map((item) => item.id === documentId ? { ...item, content } : item) } : current);
    queue?.change(documentId, content);
  };
  const addAnnotation = (annotation: Annotation): void => setData((current) => current ? { ...current, annotations: [...current.annotations, annotation] } : current);
  return <>{modelSettingsPanel}<WritingScreen
    key={data.project.id}
    data={data}
    active={active}
    annotations={annotations}
    counts={counts}
    onSave={async () => {
      try {
        await flushManuscript();
        window.document.querySelector(".save-state")?.animate(
          [{ backgroundColor: "#ecdcb7" }, { backgroundColor: "transparent" }], 850
        );
      } catch (cause) {
        setError(message(cause, "保存失败，请重试。"));
      }
    }}
    saveStatus={saveStatus}
    saveLabel={saveLabel}
    preferences={preferences}
    cruiseMode={cruiseSettings?.mode ?? "off"}
    cruiseStatus={cruiseStatus}
    developerAvailable={developerAvailable}
    sidebarOpen={sidebarOpen}
    sidebarTab={sidebarTab}
    sidebarWidth={sidebarWidth}
    focusedAnnotationId={focusedAnnotationId}
    annotationPositions={annotationPositions}
    stuck={stuck}
    story={story}
    reviewActivity={review}
    reviewPanel={<ReviewPanel session={review} documents={data.documents} manuscriptMode={data.project.manuscriptMode} />}
    recoveryKey={(document) => `${document.id}:${recovery?.id === document.id ? "conflict" : "current"}`}
    onBack={returnToProjects}
    onCruiseMode={(mode) => {
      if (mode === "quiet" && !cruiseSettings?.confirmedAt) {
        setCruiseConsentOpen(true);
        return;
      }
      void updateCruiseMode(mode, false);
    }}
    onCruiseInterval={() => setCruiseIntervalOpen(true)}
    onOpenDeveloper={() => setDeveloperOpen(true)}
    onOpenModelSettings={() => setModelSettingsOpen(true)}
    onSelectDocument={(document) => {
        if (projectTransition.current) return;
        const token = openingToken.current;
        void queue?.flush(active.id).then(() => {
          if (!isCurrentProject(data.project.id, token)) return;
          setActiveId(document.id);
          setSelection(null);
          window.document.getElementById(`document-${document.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
        }).catch((cause) => setError(message(cause, "保存失败，暂时无法切换章节")));
    }}
    onCreateDocument={() => {
      if (projectTransition.current) return;
      const token = openingToken.current;
      void flushManuscript().then(async () => {
        const current = dataRef.current;
        if (!current || !isCurrentProject(current.project.id, token) || current.project.id !== data.project.id) return;
        const result = await window.hobbes.createDocument({ projectId: current.project.id, afterDocumentId: active.id, expectedStructureRevision: current.project.structureRevision });
        if (!isCurrentProject(current.project.id, token) || result.project.structureRevision < (dataRef.current?.project.structureRevision ?? 0)) return;
        const created = result.documents.find((document) => !current.documents.some((old) => old.id === document.id));
        result.documents.filter((document) => !dataRef.current?.documents.some((local) => local.id === document.id)).forEach((document) => queue?.track(document));
        setWordCounts((current) => Object.fromEntries(result.documents.map((document) => [
          document.id,
          current[document.id] ?? countManuscriptWords(getDocumentText(document.content))
        ])));
        setData((current) => current ? mergeStructure(current, result) : current);
        if (created) {
          setActiveId(created.id);
          setSelection(null);
          requestAnimationFrame(() => {
            const section = window.document.getElementById(`document-${created.id}`);
            section?.scrollIntoView({ block: "start" });
            section?.querySelector<HTMLInputElement>(".chapter-title")?.select();
          });
        }
      }).catch((cause) => { if (isCurrentProject(data.project.id, token)) setError(message(cause, "无法新建章节")); });
    }}
    onTrashDocument={(document) => setTrashConfirm({ kind: "document", document })}
    onOpenTrash={() => void openTrash()}
    onOpenStory={() => setStoryOpen(true)}
    onOpenExport={() => setExportOpen(true)}
    onOpenSidebar={(tab) => openSidebar(tab)}
    onSelectSidebar={(tab) => { setSidebarTab(tab); if (tab !== "annotations") setFocusedAnnotationId(null); }}
    onCloseSidebar={closeSidebar}
    onResizeSidebar={resizeSidebar}
    onPreferenceChange={(value) => void updatePreference(value)}
    onActivate={(documentId) => { setActiveId(documentId); setSelection(null); }}
    onContentChange={changeContent}
    onTitleChange={(documentId, title) => {
      if (recovery || projectTransition.current || closeInFlight.current) return;
      setActiveId(documentId);
      pendingTitles.current.set(documentId, { projectId: data.project.id, documentId, title });
      setTitleSave({ state: "saving" });
      setData((current) => current ? {
        ...current,
        documents: current.documents.map((item) => item.id === documentId ? { ...item, title } : item)
      } : current);
    }}
    onTitleBlur={() => void flushPendingTitle().catch((cause) => setError(message(cause, "无法重命名")))}
    onSelection={(documentId, nextSelection) => {
      setActiveId(documentId);
      setSelection(nextSelection);
    }}
    onSaveTag={async (documentId, text, currentSelection) => {
      const token = openingToken.current;
      await saveDocumentNow(documentId);
      if (!isCurrentProject(data.project.id, token)) return;
      const tag: AuthorTag = await window.hobbes.addTag({ documentId, text, selection: currentSelection });
      if (!isCurrentProject(data.project.id, token)) return;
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
    onEditAnnotation={async (item, text) => {
      const updated = await window.hobbes.updateTag({ projectId: item.projectId, id: item.id, text });
      setData((current) => current?.project.id === item.projectId ? {
        ...current, annotations: current.annotations.map((note) => note.id === item.id ? updated : note)
      } : current);
    }}
    onDeleteAnnotation={async (id) => {
      setTrashConfirm({ kind: "annotation", id });
    }}
    onClearMemory={async () => { await openedMemory?.clear(data.memory); }}
    onQuit={() => requestClose(true)}
    closing={closing || screen === "switching-project" || !!recovery}
  >
    {exportOpen && <ExportDialog project={data} currentDocumentId={active.id} onClose={() => setExportOpen(false)} onExport={async (input) => {
      await flushForReading(input.projectId);
      return window.hobbes.exportManuscript(input);
    }} />}
    {storyOpen && <StoryInfoDialog value={data.storyInfo} onDirtyChange={(dirty) => { storyDirty.current = dirty; }} onClose={() => {
      storyDirty.current = false;
      setStoryOpen(false);
      if (closePending.current) {
        closePending.current = false;
        requestClose(quitAfterSave.current);
      }
    }} onSave={async (title, description) => {
      const token = openingToken.current;
      const storyInfo = await window.hobbes.updateStoryInfo({ projectId: data.project.id, title, description, expectedRevision: data.storyInfo.revision });
      if (!isCurrentProject(data.project.id, token)) return storyInfo;
      setData((current) => current ? { ...current, storyInfo } : current);
      const projects = await window.hobbes.listProjects();
      if (isCurrentProject(data.project.id, token)) setProjects(projects);
      return storyInfo;
    }} />}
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
        ? "章节和批注可恢复。废稿不计字数，不发给 Hobbes。"
        : "可从废稿箱恢复到原位置。"}
      busy={trashConfirmBusy}
      onCancel={() => setTrashConfirm(null)}
      onConfirm={() => void confirmTrash()}
    />}
    {cruiseConsentOpen && cruiseDisclosure && <CruiseConsentDialog
      disclosure={cruiseDisclosure}
      busy={cruiseBusy}
      onCancel={() => setCruiseConsentOpen(false)}
      onConfirm={() => void updateCruiseMode("quiet", true)}
    />}
    {cruiseIntervalOpen && cruiseSettings && <CruiseIntervalDialog
      value={cruiseSettings.intervalMinutes}
      busy={cruiseBusy}
      onCancel={() => setCruiseIntervalOpen(false)}
      onSave={(minutes) => void updateCruiseInterval(minutes)}
    />}
    {developerOpen && developerAvailable && <DeveloperPanel projectId={data.project.id} onClose={() => setDeveloperOpen(false)} />}
    {error ? <ErrorToast message={error} onDismiss={() => setError(null)} />
      : cruiseError ? <ErrorToast message={cruiseError} transient onDismiss={() => setCruiseError(null)} /> : null}
  </WritingScreen>
    {recovery && <RecoveryDialog
      title={data.project.manuscriptMode === "chapters" ? recovery.title || `第 ${data.documents.findIndex((item) => item.id === recovery.id) + 1} 章` : ""}
      error={recoveryError}
      busy={resolving || closing || screen === "switching-project"}
      onBack={storyDirty.current ? undefined : returnToProjects}
      onResolve={resolveRecovery}
    />}
  </>;

  function isCurrentProject(projectId: string, token: number): boolean {
    return token === openingToken.current && dataRef.current?.project.id === projectId;
  }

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
  async function updateCruiseMode(mode: CruiseMode, confirmed: boolean): Promise<void> {
    if (!data || cruiseBusy) return;
    const token = openingToken.current;
    const modelRequest = modelCruiseRequest.current;
    const isCurrent = () => token === openingToken.current && modelRequest === modelCruiseRequest.current;
    setCruiseError(null);
    setCruiseBusy(true);
    try {
      const settings = await window.hobbes.updateCruiseSettings({ projectId: data.project.id, mode, confirmed, expectedModelRevision: cruiseDisclosure?.configurationRevision });
      if (!isCurrent()) return;
      setCruiseSettings(settings);
      setCruiseConsentOpen(false);
      const status = await window.hobbes.getCruiseStatus({ projectId: data.project.id });
      if (isCurrent()) setCruiseStatus(status);
    } catch (cause) {
      if (isCurrent()) setCruiseError(cruiseErrorMessage(cause, "巡航设置更新失败，请重试。"));
    } finally {
      setCruiseBusy(false);
    }
  }
  async function updateCruiseInterval(intervalMinutes: number): Promise<void> {
    if (!data || !cruiseSettings || cruiseBusy) return;
    const token = openingToken.current;
    const modelRequest = modelCruiseRequest.current;
    const isCurrent = () => token === openingToken.current && modelRequest === modelCruiseRequest.current;
    setCruiseError(null);
    setCruiseBusy(true);
    try {
      const settings = await window.hobbes.updateCruiseSettings({
        projectId: data.project.id,
        mode: cruiseSettings.mode,
        expectedModelRevision: cruiseDisclosure?.configurationRevision,
        intervalMinutes
      });
      if (!isCurrent()) return;
      setCruiseSettings(settings);
      setCruiseIntervalOpen(false);
      const status = await window.hobbes.getCruiseStatus({ projectId: data.project.id });
      if (isCurrent()) setCruiseStatus(status);
    } catch (cause) {
      if (isCurrent()) setCruiseError(cruiseErrorMessage(cause, "无法更新阅读间隔，请稍后重试。"));
    } finally {
      setCruiseBusy(false);
    }
  }
  async function resolveRecovery(action: "use-recovery" | "discard-recovery"): Promise<void> {
    if (!recovery || resolving || projectTransition.current) return;
    const token = openingToken.current;
    const { projectId, id, revision } = recovery;
    setResolving(true);
    setRecoveryError(null);
    try {
      const document = await window.hobbes.resolveDocumentRecovery({ projectId, documentId: id, action, expectedRevision: revision });
      if (!isCurrentProject(projectId, token)) return;
      saves.current?.track(document);
      setData((current) => current ? {
        ...current,
        documents: current.documents.map((item) => item.id === id
          ? { ...item, content: document.content, revision: document.revision, updatedAt: document.updatedAt }
          : item)
      } : current);
      setWordCounts((current) => ({ ...current, [id]: countManuscriptWords(getDocumentText(document.content)) }));
      setSaveStates((current) => ({ ...current, [id]: { state: "saved" } }));
      setRecoveries((items) => items.slice(1));
    } catch (cause) {
      if (isCurrentProject(projectId, token)) setRecoveryError(message(cause, "恢复失败，请重试。"));
    } finally {
      if (isCurrentProject(projectId, token)) setResolving(false);
    }
  }
  async function openTrash(): Promise<void> {
    if (!data || projectTransition.current) return;
    const token = openingToken.current;
    try {
      const [documents, annotations] = await Promise.all([
        window.hobbes.listTrashedDocuments({ projectId: data!.project.id }),
        window.hobbes.listTrashedTags({ projectId: data!.project.id })
      ]);
      if (!isCurrentProject(data.project.id, token)) return;
      setTrashedDocuments(documents);
      setTrashedAnnotations(annotations);
      setTrashOpen(true);
    } catch (cause) {
      if (isCurrentProject(data.project.id, token)) setError(message(cause, "无法打开废稿箱"));
    }
  }
  async function moveDocumentToTrash(document: Document): Promise<void> {
    const token = openingToken.current;
    if (!data || projectTransition.current || data.project.manuscriptMode !== "chapters" || data.documents.length <= 1) return;
    try {
      await flushManuscript();
      const current = dataRef.current;
      if (!current || !isCurrentProject(data.project.id, token)) return;
      const previousIndex = data.documents.findIndex((item) => item.id === document.id);
      const result = await window.hobbes.moveDocumentToTrash({
        projectId: current.project.id,
        documentId: document.id,
        expectedStructureRevision: current.project.structureRevision
      });
      if (!isCurrentProject(data.project.id, token) || result.project.structureRevision < (dataRef.current?.project.structureRevision ?? 0)) return;
      stuck.discard();
      setData((current) => current ? {
        ...mergeStructure(current, result),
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
      if (isCurrentProject(data.project.id, token)) setError(message(cause, "无法将章节移到废稿箱"));
    }
  }
  async function moveAnnotationToTrash(id: string): Promise<void> {
    if (!data || projectTransition.current) return;
    const token = openingToken.current;
    try {
      await window.hobbes.deleteTag({ projectId: data.project.id, id });
      if (!isCurrentProject(data.project.id, token)) return;
      stuck.discard();
      setData((current) => current ? { ...current, annotations: current.annotations.filter((item) => item.id !== id) } : current);
      if (focusedAnnotationId === id) setFocusedAnnotationId(null);
    } catch (cause) {
      if (isCurrentProject(data.project.id, token)) setError(message(cause, "无法将批注移到废稿箱"));
    }
  }
  async function confirmTrash(): Promise<void> {
    if (!data || !trashConfirm || trashConfirmBusy || projectTransition.current) return;
    const token = openingToken.current;
    const pending = trashConfirm;
    setTrashConfirmBusy(true);
    try {
      if (pending.kind === "document") await moveDocumentToTrash(pending.document);
      else await moveAnnotationToTrash(pending.id);
      if (isCurrentProject(data.project.id, token)) setTrashConfirm(null);
    } finally {
      if (isCurrentProject(data.project.id, token)) setTrashConfirmBusy(false);
    }
  }
  async function restoreDocument(document: TrashedDocument): Promise<void> {
    if (!data || projectTransition.current) return;
    const token = openingToken.current;
    setTrashBusyId(document.id);
    try {
      await flushManuscript();
      const current = dataRef.current;
      if (!current || !isCurrentProject(data.project.id, token)) return;
      await window.hobbes.restoreDocument({
        projectId: current.project.id,
        documentId: document.id,
        expectedStructureRevision: current.project.structureRevision
      });
      if (!isCurrentProject(data.project.id, token)) return;
      const refreshed = await window.hobbes.openProject({ projectId: data.project.id });
      if (!isCurrentProject(data.project.id, token) || refreshed.project.structureRevision < (dataRef.current?.project.structureRevision ?? 0)) return;
      const restored = refreshed.documents.find((item) => item.id === document.id);
      if (restored && !dataRef.current?.documents.some((item) => item.id === restored.id)) saves.current?.track(restored);
      setData((latest) => latest ? {
        ...mergeStructure(latest, refreshed),
        annotations: [...latest.annotations, ...refreshed.annotations.filter((item) => item.documentId === document.id && !latest.annotations.some((existing) => existing.id === item.id))]
      } : latest);
      setWordCounts((counts) => Object.fromEntries(refreshed.documents.map((item) => [
        item.id, counts[item.id] ?? countManuscriptWords(getDocumentText(item.content))
      ])));
      setActiveId(document.id);
      setSelection(null);
      setFocusedAnnotationId(null);
      setTrashedDocuments((current) => current.filter((item) => item.id !== document.id));
      requestAnimationFrame(() => window.document.getElementById(`document-${document.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
    } catch (cause) {
      if (isCurrentProject(data.project.id, token)) setError(message(cause, "无法恢复章节"));
    } finally {
      if (isCurrentProject(data.project.id, token)) setTrashBusyId(null);
    }
  }
  async function restoreAnnotation(annotation: TrashedAnnotation): Promise<void> {
    if (!data || projectTransition.current) return;
    const token = openingToken.current;
    setTrashBusyId(annotation.id);
    try {
      const restored = await window.hobbes.restoreTag({ projectId: data.project.id, id: annotation.id });
      if (!isCurrentProject(data.project.id, token)) return;
      setData((current) => current ? { ...current, annotations: [...current.annotations, restored] } : current);
      setTrashedAnnotations((current) => current.filter((item) => item.id !== annotation.id));
    } catch (cause) {
      if (isCurrentProject(data.project.id, token)) setError(message(cause, "恢复失败。若章节已移除，请先恢复章节。"));
    } finally {
      if (isCurrentProject(data.project.id, token)) setTrashBusyId(null);
    }
  }

  function requestClose(quit = false): void {
    if (closeInFlight.current) return;
    quitAfterSave.current = quit;
    if (modelCloseGuard.current) {
      modelCloseGuard.current(() => requestClose(quit));
      return;
    }
    if (storyDirty.current) {
      closePending.current = true;
      setStoryOpen(true);
      setError("请先保存或放弃故事信息的修改。");
      return;
    }
    closeInFlight.current = true;
    setClosing(true);
    setError(null);
    void (async () => {
      try {
        await flushManuscript();
        await window.hobbes.closeReady({ quit: quitAfterSave.current });
      } catch (cause) {
        setError(message(cause, "内容保存失败，窗口仍保持打开。"));
        closeInFlight.current = false;
        setClosing(false);
      }
    })();
  }

  async function flushManuscript(): Promise<void> {
    await Promise.all([saves.current?.flushAll(), flushPendingTitle()]);
  }

  async function flushForReading(projectId: string): Promise<void> {
    const queue = saves.current;
    const token = openingToken.current;
    if (!queue || projectTransition.current || dataRef.current?.project.id !== projectId) throw new Error("项目已切换，请重新打开操作。");
    if (storyDirty.current) throw new Error("请先保存或放弃故事信息的修改。");
    await flushManuscript();
    if (saves.current !== queue || projectTransition.current || !isCurrentProject(projectId, token)) throw new Error("项目已切换，请重新打开操作。");
  }

  async function flushPendingTitle(): Promise<void> {
    if (titleFlush.current) return titleFlush.current;
    if (!pendingTitles.current.size) return;
    const run = async (): Promise<void> => {
      while (pendingTitles.current.size > 0) {
        const draft = pendingTitles.current.values().next().value;
        if (!draft) break;
        pendingTitles.current.delete(draft.documentId);
        const current = dataRef.current;
        if (!current || current.project.id !== draft.projectId) continue;
        try {
          const result = await window.hobbes.renameDocument({
            projectId: draft.projectId,
            documentId: draft.documentId,
            title: draft.title,
            expectedStructureRevision: current.project.structureRevision
          });
          const latest = dataRef.current;
          if (!latest || latest.project.id !== draft.projectId || result.project.structureRevision < latest.project.structureRevision) continue;
          result.documents.filter((document) => !latest.documents.some((local) => local.id === document.id)).forEach((document) => saves.current?.track(document));
          // The next rename needs the acknowledged revision before React renders.
          dataRef.current = { ...latest, project: result.project };
          const renamedId = pendingTitles.current.has(draft.documentId) ? undefined : draft.documentId;
          setData((current) => current ? mergeStructure(current, result, renamedId) : current);
        } catch (cause) {
          if (dataRef.current?.project.id === draft.projectId && !pendingTitles.current.has(draft.documentId)) {
            pendingTitles.current.set(draft.documentId, draft);
          }
          throw cause;
        }
      }
    };
    const running = run().then(() => setTitleSave({ state: "saved" }), (cause) => {
      setTitleSave({ state: "error", error: message(cause, "章名保存失败") });
      throw cause;
    }).finally(() => {
      if (titleFlush.current === running) titleFlush.current = null;
    });
    titleFlush.current = running;
    return running;
  }
}

function message(cause: unknown, fallback: string): string { return cause instanceof Error ? cause.message : fallback; }

function readSidebarWidth(): number {
  const stored = Number(localStorage.getItem("hobbes.sidebar.width"));
  return Number.isFinite(stored) && stored >= MIN_SIDEBAR_WIDTH ? stored : DEFAULT_SIDEBAR_WIDTH;
}

/** Structure responses do not own the renderer's current manuscript or title drafts. */
function mergeStructure(current: ProjectData, result: ProjectStructureResult, renamedId?: string): ProjectData {
  if (current.project.id !== result.project.id || result.project.structureRevision < current.project.structureRevision) return current;
  return {
    ...current,
    project: result.project,
    documents: result.documents.map((document) => {
      const local = current.documents.find((item) => item.id === document.id);
      return local ? { ...local, order: document.order, title: document.id === renamedId ? document.title : local.title } : document;
    })
  };
}
