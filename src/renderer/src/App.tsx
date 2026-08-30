import { useCallback, useEffect, useMemo, useState } from "react";
import type { Annotation, AuthorTag } from "../../domain/annotation";
import type { DocumentContent } from "../../domain/document";
import type { ProjectData } from "../../domain/project";
import type { StuckQuestion } from "../../shared/stuck";
import type { StuckSaveResult } from "../../shared/stuck";
import type { ProjectMemorySnapshot } from "../../domain/memory";
import { Editor, type AnchorLayout, type Selection } from "./editor/Editor";
import { AssistantPanel } from "./side/AssistantPanel";
import { TagPanel } from "./side/TagPanel";
import { DocumentSaveQueue, type SaveStatus } from "./saveQueue";

export function App(): React.JSX.Element {
  const [data, setData] = useState<ProjectData | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [tagsOpen, setTagsOpen] = useState(true);
  const [assistantOpen, setAssistantOpen] = useState(true);
  const [anchorLayout, setAnchorLayout] = useState<AnchorLayout>({ pageTop: 0, height: 0, tops: {}, selectionTop: null });
  const [saveStates, setSaveStates] = useState<Record<string, SaveStatus>>({});

  const saves = useMemo(
    () =>
      new DocumentSaveQueue(
        (input) => window.hobbes.saveDocument(input),
        (saved, latestContent) => {
          setData((current) =>
            current
              ? {
                  ...current,
                  documents: current.documents.map((item) =>
                    item.id === saved.id ? { ...saved, content: latestContent } : item
                  )
                }
              : current
          );
        },
        (id, status) => setSaveStates((current) => ({ ...current, [id]: status }))
      ),
    []
  );

  useEffect(() => {
    void window.hobbes.openProject().then((project) => {
      project.documents.forEach((document) => saves.track(document));
      setData(project);
      setActiveId(project.documents[0]?.id ?? null);
    });
    const stopCloseListener = window.hobbes.onCloseRequested(() => {
      void saves.flushAll().then(() => window.hobbes.closeReady()).catch(() => undefined);
    });
    return () => {
      stopCloseListener();
      void saves.flushAll();
    };
  }, [saves]);

  const active = data?.documents.find((document) => document.id === activeId) ?? null;
  const annotations = useMemo(
    () => data?.annotations.filter((item) => item.documentId === activeId) ?? [],
    [activeId, data?.annotations]
  );
  const updateAnchorLayout = useCallback((layout: AnchorLayout) => setAnchorLayout(layout), []);

  const changeContent = (content: DocumentContent): void => {
    if (!active) return;
    setData((current) =>
      current
        ? {
            ...current,
            documents: current.documents.map((item) => (item.id === active.id ? { ...item, content } : item))
          }
        : current
    );
    saves.change(active.id, content);
  };

  const saveNow = async (): Promise<void> => {
    if (!active) throw new Error("No active document");
    await saves.flush(active.id);
  };

  const startStuck = async (currentSelection: Selection, difficulty: string, requestId: string, sessionId: string): Promise<StuckQuestion> => {
    if (!active) throw new Error("No active document");
    await saveNow();
    return window.hobbes.startStuck({ documentId: active.id, requestId, sessionId, difficulty, ...currentSelection });
  };

  const addTag = async (text: string, currentSelection: Selection): Promise<AuthorTag> => {
    if (!active) throw new Error("No active document");
    await saveNow();
    return window.hobbes.addTag({ documentId: active.id, text, selection: currentSelection });
  };

  const addAnnotation = (annotation: Annotation): void => {
    setData((current) => current ? { ...current, annotations: [...current.annotations, annotation] } : current);
  };

  const applyStuckSave = (result: StuckSaveResult): void => {
    setData((current) => current ? {
      ...current,
      annotations: [...current.annotations, result.annotation],
      memory: result.memory
    } : current);
  };

  const updateMemory = (memory: ProjectMemorySnapshot): void => {
    setData((current) => current ? { ...current, memory } : current);
  };

  const saveTag = async (text: string, currentSelection: Selection): Promise<void> => {
    const tag = await addTag(text, currentSelection);
    addAnnotation(tag);
    setTagsOpen(true);
  };

  const deleteTag = async (id: string): Promise<void> => {
    await window.hobbes.deleteTag({ id });
    setData((current) =>
      current ? { ...current, annotations: current.annotations.filter((item) => item.id !== id) } : current
    );
  };

  if (!data || !active) {
    return <main className="loading">正在打开项目…</main>;
  }

  const saveStatus = saveStates[active.id] ?? { state: "saved" as const };
  const saveLabel =
    saveStatus.state === "saving"
      ? "保存中"
      : saveStatus.state === "error"
        ? saveStatus.error?.includes("revision conflict")
          ? "保存冲突"
          : "保存失败"
        : "已保存";

  return (
    <div
      className="app-shell"
      style={{
        "--tag-width": tagsOpen ? "260px" : "42px",
        "--assistant-width": assistantOpen ? "300px" : "42px"
      } as React.CSSProperties}
    >
      <nav className="chapters">
        <h1>{data.project.title}</h1>
        <p className="nav-label">章节</p>
        {data.documents.map((document) => (
          <button
            className={document.id === activeId ? "chapter active" : "chapter"}
            key={document.id}
            onClick={() => {
              if (document.id === activeId) return;
              void saves.flush(active.id).then(() => {
                setActiveId(document.id);
                setSelection(null);
              }).catch(() => undefined);
            }}
          >
            {document.title}
          </button>
        ))}
      </nav>

      <main className="writing-space">
        <header className="document-header">
          <div>
            <p className="eyebrow">正文</p>
            <h2>{active.title}</h2>
          </div>
          <span className={`save-state ${saveStatus.state}`} title={saveStatus.error}>
            {saveLabel}
          </span>
        </header>
        <Editor
          key={active.id}
          content={active.content}
          annotations={annotations}
          onChange={changeContent}
          onSelection={setSelection}
          onSaveTag={saveTag}
          onLayout={updateAnchorLayout}
        />
      </main>

      <TagPanel
        open={tagsOpen}
        annotations={annotations}
        layout={anchorLayout}
        onToggle={() => setTagsOpen((value) => !value)}
        onDelete={deleteTag}
      />
      <AssistantPanel
        open={assistantOpen}
        documentId={active.id}
        projectId={data.project.id}
        memory={data.memory}
        selection={selection}
        onToggle={() => setAssistantOpen((value) => !value)}
        onStart={startStuck}
        onSaved={applyStuckSave}
        onMemoryChanged={updateMemory}
      />
    </div>
  );
}
