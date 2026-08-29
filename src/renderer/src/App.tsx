import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Annotation, AuthorTag } from "../../domain/annotation";
import type { Document, DocumentContent } from "../../domain/document";
import type { ProjectData } from "../../domain/project";
import type { StuckQuestion } from "../../shared/stuck";
import { Editor, type AnchorLayout, type Selection } from "./editor/Editor";
import { AssistantPanel } from "./side/AssistantPanel";
import { TagPanel } from "./side/TagPanel";

export function App(): React.JSX.Element {
  const [data, setData] = useState<ProjectData | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [tagsOpen, setTagsOpen] = useState(true);
  const [assistantOpen, setAssistantOpen] = useState(true);
  const [anchorLayout, setAnchorLayout] = useState<AnchorLayout>({ pageTop: 0, height: 0, tops: {}, selectionTop: null });
  const [saveState, setSaveState] = useState<"saved" | "saving" | "error">("saved");
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    void window.hobbes.openProject().then((project) => {
      setData(project);
      setActiveId(project.documents[0]?.id ?? null);
    });
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, []);

  const active = data?.documents.find((document) => document.id === activeId) ?? null;
  const annotations = useMemo(
    () => data?.annotations.filter((item) => item.documentId === activeId) ?? [],
    [activeId, data?.annotations]
  );
  const updateAnchorLayout = useCallback((layout: AnchorLayout) => setAnchorLayout(layout), []);

  const updateDocument = (saved: Document, keepContent?: DocumentContent): void => {
    setData((current) =>
      current
        ? {
            ...current,
            documents: current.documents.map((item) =>
              item.id === saved.id ? { ...saved, content: keepContent ?? saved.content } : item
            )
          }
        : current
    );
  };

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
    setSaveState("saving");
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      void window.hobbes
        .saveDocument({ id: active.id, content })
        .then((saved) => {
          updateDocument(saved, content);
          setSaveState("saved");
        })
        .catch(() => setSaveState("error"));
    }, 500);
  };

  const saveNow = async (): Promise<Document> => {
    if (!active) throw new Error("No active document");
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const saved = await window.hobbes.saveDocument({ id: active.id, content: active.content });
    updateDocument(saved, active.content);
    setSaveState("saved");
    return saved;
  };

  const startStuck = async (currentSelection: Selection): Promise<StuckQuestion> => {
    if (!active) throw new Error("No active document");
    await saveNow();
    return window.hobbes.startStuck({ documentId: active.id, ...currentSelection });
  };

  const addTag = async (text: string, currentSelection: Selection): Promise<AuthorTag> => {
    if (!active) throw new Error("No active document");
    await saveNow();
    return window.hobbes.addTag({ documentId: active.id, text, selection: currentSelection });
  };

  const addAnnotation = (annotation: Annotation): void => {
    setData((current) => current ? { ...current, annotations: [...current.annotations, annotation] } : current);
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
              setActiveId(document.id);
              setSelection(null);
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
          <span className={`save-state ${saveState}`}>{saveState === "saving" ? "保存中" : saveState === "error" ? "保存失败" : "已保存"}</span>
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
        selection={selection}
        onToggle={() => setAssistantOpen((value) => !value)}
        onStart={startStuck}
        onSaved={addAnnotation}
      />
    </div>
  );
}
