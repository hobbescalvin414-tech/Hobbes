import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Annotation, AuthorTag } from "../../domain/annotation";
import type { Document, DocumentContent } from "../../domain/document";
import { untitled, type ProjectData, type ProjectSummary } from "../../domain/project";
import type { EditorPreferences } from "../../domain/preferences";
import { defaultEditorPreferences } from "../../domain/preferences";
import { countManuscriptWords } from "../../domain/wordCount";
import type { Selection } from "./editor/Editor";
import { flushWritingHistory } from "./editor/writing";
import { ProjectList } from "./project/ProjectList";
import { RecoveryDialog } from "./recovery/RecoveryDialog";
import {
  DEFAULT_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  type SidebarTab
} from "./side/RightSidebar";
import { useStuckSession } from "./stuck/useStuckSession";
import { useManuscript } from "./writing/useManuscript";
import { StoryInfoDialog } from "./story/StoryInfoDialog";
import { useStorySession } from "./story/useStorySession";
import { useTrash } from "./trash/useTrash";
import { TrashDialog } from "./trash/TrashDialog";
import { TrashConfirmDialog } from "./trash/TrashConfirmDialog";
import { WritingScreen } from "./writing/WritingScreen";
import { CruiseConsentDialog } from "./cruise/CruiseConsentDialog";
import { CruiseIntervalDialog } from "./cruise/CruiseIntervalDialog";
import { ExportDialog } from "./export/ExportDialog";
import { CharacterPanel, useCharacterReports } from "./side/CharacterPanel";
import { LibraryPanel } from "./review/LibraryPanel";
import { ReviewPanel } from "./review/ReviewPanel";
import { useReviewSession } from "./review/useReviewSession";
import { DeveloperPanel } from "./developer/DeveloperPanel";
import { MemoryRefresh } from "./memory/MemoryRefresh";
import { ModelSettingsPanel, type ModelSettingsClose } from "./settings/ModelSettingsPanel";
import { ErrorToast } from "./ErrorToast";
import { useCruise } from "./cruise/useCruise";

type Screen = "booting" | "project-list" | "opening-project" | "writing" | "switching-project";

async function openWithRecoveries(projectId: string) {
  const { recoveryDocumentIds, ...project } = await window.hobbes.openProject({ projectId });
  const pending = new Set(recoveryDocumentIds);
  return { project, recoveries: project.documents.filter((document) => pending.has(document.id)) };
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
  const [preferences, setPreferences] = useState<EditorPreferences>(defaultEditorPreferences());
  const [error, setError] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false);
  const modelCloseGuard = useRef<ModelSettingsClose | null>(null);
  const registerModelClose = useCallback((close: ModelSettingsClose | null) => { modelCloseGuard.current = close; }, []);
  const [storyOpen, setStoryOpen] = useState(false);
  const [developerAvailable, setDeveloperAvailable] = useState(false);
  const [developerOpen, setDeveloperOpen] = useState(false);
  const openingToken = useRef(0);
  const projectTransition = useRef(false);
  const dataRef = useRef<ProjectData | null>(null);
  const storyDirty = useRef(false);
  const closePending = useRef(false);
  const quitAfterSave = useRef(false);
  const closeInFlight = useRef(false);
  const [closing, setClosing] = useState(false);
  const preferenceRequest = useRef(0);
  const lastSidebarWidth = useRef(sidebarWidth);
  const memoryRefresh = useRef<MemoryRefresh | null>(null);
  dataRef.current = data;
  const manuscript = useManuscript(dataRef, setData);
  const { recovery, wordCounts } = manuscript;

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

  const cruise = useCruise(screen === "writing" ? data?.project.id : undefined, (status) => {
    void memoryRefresh.current?.cruiseCompleted(status).catch(() => undefined);
  });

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

  const applyProject = (project: ProjectData, pending: Document[] = []): void => {
    openingToken.current++;
    trackMemory(project.project.id);
    manuscript.open(project, pending);
    setActiveId(project.documents[0]?.id ?? null);
    setSelection(null);
    setFocusedAnnotationId(null);
    setAnnotationPositions({});
    setSidebarOpen(false);
    setSidebarTab("tools");
    trash.reset();
    setDeveloperOpen(false);
    setExportOpen(false);
    setScreen("writing");
  };

  const openProject = async (projectId: string): Promise<void> => {
    if (projectTransition.current) return;
    projectTransition.current = true;
    const token = ++openingToken.current;
    memoryRefresh.current?.dispose();
    setScreen(data ? "switching-project" : "opening-project");
    setError(null);
    try {
      await manuscript.flush();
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
    return () => { cancelled = true; stop(); memoryRefresh.current?.dispose(); };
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
    cruise.status?.lastCompletedAt,
    flushForReading,
    refreshMemory,
    setError
  );

  const stuck = useStuckSession({
    projectId: data?.project.id ?? null,
    documentId: active?.id ?? null,
    selection,
    onStart: async (documentId, currentSelection, difficulty, requestId, sessionId, signal) => {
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

  const session = openingToken.current;
  const trash = useTrash({
    currentProject: () => !projectTransition.current && session === openingToken.current ? dataRef.current : null,
    manuscript,
    setData,
    onError: setError,
    onRemoved(target, nextId) {
      stuck.discard();
      if (target.kind === "annotation") {
        if (focusedAnnotationId === target.id) setFocusedAnnotationId(null);
        return;
      }
      if (activeId === target.id) {
        setActiveId(nextId);
        setSelection(null);
      }
      setFocusedAnnotationId(null);
      setAnnotationPositions((current) => {
        const next = { ...current };
        delete next[target.id];
        return next;
      });
    },
    onRestored(id) {
      setActiveId(id);
      setSelection(null);
      setFocusedAnnotationId(null);
      requestAnimationFrame(() => window.document.getElementById(`document-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
    }
  });

  const character = useCharacterReports(screen === "writing" ? data?.project.id ?? null : null,
    sidebarOpen && sidebarTab === "character", flushForReading);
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

  const modelSettingsPanel = modelSettingsOpen ? <ModelSettingsPanel api={window.hobbes} onChanged={()=>{
    cruise.refresh();
    window.dispatchEvent(new Event("hobbes-model-changed"));
  }} registerClose={registerModelClose} onClose={() => setModelSettingsOpen(false)} /> : null;

  if (screen === "booting" || screen === "opening-project") return <>{modelSettingsPanel}<main className="loading">正在打开项目…</main></>;
  if (screen === "project-list" || !data || !active) return <>{modelSettingsPanel}<ProjectList onModelSettings={() => setModelSettingsOpen(true)} projects={projects} onChange={setProjects} error={error} onOpen={openProject} onCreate={async (template, title, importId) => {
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

  const returnToProjects = async (): Promise<void> => {
    if (projectTransition.current) return;
    projectTransition.current = true;
    openingToken.current += 1;
    setScreen("switching-project");
    try {
      await manuscript.flush();
      await window.hobbes.cancelCruise({ projectId: data.project.id });
      setProjects(await window.hobbes.listProjects());
      stuck.discard();
      closeSidebar();
      memoryRefresh.current?.dispose();
      manuscript.close();
      setScreen("project-list");
    } catch (cause) {
      setScreen("writing");
      const report = recovery ? manuscript.setRecoveryError : setError;
      report(message(cause, "无法离开当前项目"));
    } finally {
      projectTransition.current = false;
    }
  };
  const changeContent = (documentId: string, content: DocumentContent): void => {
    if (recovery || projectTransition.current || closeInFlight.current) return;
    setActiveId(documentId);
    manuscript.change(documentId, content);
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
        await manuscript.flush();
        window.document.querySelector(".save-state")?.animate(
          [{ backgroundColor: "#ecdcb7" }, { backgroundColor: "transparent" }], 850
        );
      } catch (cause) {
        setError(message(cause, "保存失败，请重试。"));
      }
    }}
    saveStatus={manuscript.saveStatus}
    saveLabel={manuscript.saveLabel}
    preferences={preferences}
    cruiseMode={cruise.settings?.mode ?? "off"}
    cruiseStatus={cruise.status}
    developerAvailable={developerAvailable}
    sidebarOpen={sidebarOpen}
    sidebarTab={sidebarTab}
    sidebarWidth={sidebarWidth}
    focusedAnnotationId={focusedAnnotationId}
    annotationPositions={annotationPositions}
    stuck={stuck}
    story={story}
    characterPanel={<CharacterPanel session={character} selection={selection} documentId={active.id} />}
    reviewActivity={character.busy ? { busy: true, activity: "正在读人物经历", pose: "thinking" } : review}
    libraryPanel={<LibraryPanel projectId={data.project.id} busy={review.busy} selected={review.passages}
      onReview={(passages) => { review.setPassages(passages); setSidebarTab("review"); }} />}
    reviewPanel={<ReviewPanel session={review} documents={data.documents} manuscriptMode={data.project.manuscriptMode} />}
    recoveryKey={(document) => `${document.id}:${recovery?.id === document.id ? "conflict" : "current"}`}
    onBack={returnToProjects}
    onCruiseMode={cruise.selectMode}
    onCruiseInterval={cruise.openInterval}
    onOpenDeveloper={() => setDeveloperOpen(true)}
    onOpenModelSettings={() => setModelSettingsOpen(true)}
    onSelectDocument={(document) => {
        if (projectTransition.current) return;
        const token = openingToken.current;
        void manuscript.flushDocument(active.id).then(() => {
          if (!isCurrentProject(data.project.id, token)) return;
          setActiveId(document.id);
          setSelection(null);
          window.document.getElementById(`document-${document.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
        }).catch((cause) => setError(message(cause, "保存失败，暂时无法切换章节")));
    }}
    onCreateDocument={() => {
      if (projectTransition.current) return;
      const token = openingToken.current;
      void manuscript.flush().then(async () => {
        const current = dataRef.current;
        if (!current || !isCurrentProject(current.project.id, token) || current.project.id !== data.project.id) return;
        const result = await window.hobbes.createDocument({ projectId: current.project.id, afterDocumentId: active.id, expectedStructureRevision: current.project.structureRevision });
        if (!isCurrentProject(current.project.id, token) || !manuscript.applyStructure(result)) return;
        const created = result.documents.find((document) => !current.documents.some((old) => old.id === document.id));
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
    onTrashDocument={(document) => trash.ask({ kind: "document", id: document.id, title: document.title })}
    onOpenTrash={trash.open}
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
      manuscript.rename(data.project.id, documentId, title);
    }}
    onTitleBlur={() => void manuscript.flushTitles().catch((cause) => setError(message(cause, "无法重命名")))}
    onSelection={(documentId, nextSelection) => {
      setActiveId(documentId);
      setSelection(nextSelection);
    }}
    onSaveTag={async (documentId, text, currentSelection) => {
      const token = openingToken.current;
      await manuscript.flushDocument(documentId);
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
      trash.ask({ kind: "annotation", id });
    }}
    onClearMemory={async () => { await openedMemory?.clear(data.memory); }}
    onQuit={() => requestClose(true)}
    closing={closing || screen === "switching-project" || !!recovery}
  >
    {exportOpen && <ExportDialog project={data} currentDocumentId={active.id} onClose={() => setExportOpen(false)} onExport={async (input) => {
      await flushForReading(input.projectId);
      return window.hobbes.exportManuscript(input);
    }} />}
    {storyOpen && <StoryInfoDialog value={data.storyInfo.title || data.project.title === untitled
      ? data.storyInfo : { ...data.storyInfo, title: data.project.title }} onDirtyChange={(dirty) => { storyDirty.current = dirty; }} onClose={() => {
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
      setData(current => current ? { ...current, project: { ...current.project, title: storyInfo.title || untitled }, storyInfo } : current);
      const projects = await window.hobbes.listProjects();
      if (isCurrentProject(data.project.id, token)) setProjects(projects);
      return storyInfo;
    }} />}
    {trash.items && <TrashDialog
      documents={trash.items.documents}
      annotations={trash.items.annotations}
      busyId={trash.busyId}
      onClose={trash.close}
      onRestoreDocument={(document) => trash.restore("document", document.id)}
      onRestoreAnnotation={(annotation) => trash.restore("annotation", annotation.id)}
    />}
    {trash.pending && <TrashConfirmDialog
      title={trash.pending.kind === "document"
        ? `将“${trash.pending.title || "未命名章节"}”移到废稿箱？`
        : "将这条批注移到废稿箱？"}
      busy={trash.busyId !== null}
      onCancel={trash.close}
      onConfirm={trash.confirm}
    />}
    {cruise.dialog === "consent" && cruise.disclosure && <CruiseConsentDialog
      busy={cruise.busy}
      onCancel={cruise.dismiss}
      onConfirm={cruise.confirm}
    />}
    {cruise.dialog === "interval" && cruise.settings && <CruiseIntervalDialog
      value={cruise.settings.intervalMinutes}
      busy={cruise.busy}
      onCancel={cruise.dismiss}
      onSave={cruise.saveInterval}
    />}
    {developerOpen && developerAvailable && <DeveloperPanel key={data.project.id} projectId={data.project.id} onClose={() => setDeveloperOpen(false)} />}
    {error ? <ErrorToast message={error} onDismiss={() => setError(null)} />
      : cruise.error ? <ErrorToast message={cruise.error} transient onDismiss={cruise.dismissError} /> : null}
  </WritingScreen>
    {recovery && <RecoveryDialog
      title={data.project.manuscriptMode === "chapters" ? recovery.title || `第 ${data.documents.findIndex((item) => item.id === recovery.id) + 1} 章` : ""}
      error={manuscript.recoveryError}
      busy={manuscript.resolving || closing || screen === "switching-project"}
      onBack={storyDirty.current ? undefined : returnToProjects}
      onResolve={(action) => { if (!projectTransition.current) return manuscript.resolveRecovery(action); }}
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
        await manuscript.flush();
        await flushWritingHistory();
        await window.hobbes.closeReady({ quit: quitAfterSave.current });
      } catch (cause) {
        setError(message(cause, "保存失败，请重试。"));
        closeInFlight.current = false;
        setClosing(false);
      }
    })();
  }

  async function flushForReading(projectId: string): Promise<void> {
    const token = openingToken.current;
    if (projectTransition.current || dataRef.current?.project.id !== projectId) throw new Error("项目已切换，请重试。");
    if (storyDirty.current) throw new Error("请先保存或放弃故事信息的修改。");
    await manuscript.flush();
    if (projectTransition.current || !isCurrentProject(projectId, token)) throw new Error("项目已切换，请重试。");
  }
}

function message(cause: unknown, fallback: string): string { return cause instanceof Error ? cause.message : fallback; }

function readSidebarWidth(): number {
  const stored = Number(localStorage.getItem("hobbes.sidebar.width"));
  return Number.isFinite(stored) && stored >= MIN_SIDEBAR_WIDTH ? stored : DEFAULT_SIDEBAR_WIDTH;
}
