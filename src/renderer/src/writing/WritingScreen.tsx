import { useEffect, useState, type ReactNode } from "react";
import { keepWritingPlace, useWritingPlace } from "./useWritingPlace";
import type { Annotation } from "../../../domain/annotation";
import type { Document, DocumentContent } from "../../../domain/document";
import type { EditorPreferences } from "../../../domain/preferences";
import type { ProjectData } from "../../../domain/project";
import type { CruiseMode, CruiseStatusView } from "../../../domain/cruise";
import type { Selection } from "../editor/Editor";
import { ProjectMemoryPanel } from "../memory/ProjectMemoryPanel";
import type { SaveStatus } from "../saveQueue";
import { AnnotationPanel } from "../side/AnnotationPanel";
import { RightSidebar, type SidebarTab } from "../side/RightSidebar";
import { ChatPanel, useChat, type ChatProps } from "../side/ChatPanel";
import type { ReviewSessionController } from "../review/useReviewSession";
import { ChapterNav } from "./ChapterNav";
import { ManuscriptFlow } from "./ManuscriptFlow";
import { WorkspaceTools } from "../side/WorkspaceTools";
import { GraphPanel, ReaderPanel } from "../story/StoryPanels";
import type { StorySession } from "../story/useStorySession";
import { FindText, findRanges, textRange } from "./FindText";
import { FormatMenu } from "./FormatMenu";
import { WritingHeader } from "./WritingHeader";

export function WritingScreen({ data, active, annotations, counts, onSave, saveStatus, saveLabel, preferences, cruiseMode, cruiseStatus, developerAvailable, sidebarOpen, sidebarTab, sidebarWidth, focusedAnnotationId, annotationPositions, chatProps, story, reviewActivity, characterPanel, reviewPanel, libraryPanel, recoveryKey, onBack, onCruiseMode, onCruiseInterval, onOpenDeveloper, onOpenModelSettings, onSelectDocument, onCreateDocument, onTrashDocument, onOpenTrash, onOpenStory, onOpenExport, onOpenSidebar, onSelectSidebar, onCloseSidebar, onResizeSidebar, onPreferenceChange, onActivate, onContentChange, onTitleChange, onTitleBlur, onSelection, onSaveTag, onOpenAnnotation, onAnnotationPositions, onEditAnnotation, onDeleteAnnotation, onClearMemory, onQuit, closing, children }: {
  data: ProjectData;
  active: Document;
  annotations: Annotation[];
  counts: { active: number; total: number; selected: number };
  onSave(): Promise<void>;
  saveStatus: SaveStatus;
  saveLabel: string;
  preferences: EditorPreferences;
  cruiseMode: CruiseMode;
  cruiseStatus: CruiseStatusView | null;
  developerAvailable: boolean;
  sidebarOpen: boolean;
  sidebarTab: SidebarTab;
  sidebarWidth: number;
  focusedAnnotationId: string | null;
  annotationPositions: Record<string, Record<string, number>>;
  chatProps: ChatProps;
  story: StorySession;
  characterPanel?: ReactNode;
  reviewPanel: ReactNode;
  libraryPanel?: ReactNode;
  reviewActivity: Pick<ReviewSessionController, "busy" | "activity" | "pose">;
  recoveryKey(document: Document): string;
  onBack(): void;
  onCruiseMode(mode: CruiseMode): void;
  onCruiseInterval(): void;
  onOpenDeveloper(): void;
  onOpenModelSettings(): void;
  onSelectDocument(document: Document): void;
  onCreateDocument(): void;
  onTrashDocument(document: Document): void;
  onOpenTrash(): void;
  onOpenStory(): void;
  onOpenExport(): void;
  onOpenSidebar(tab: SidebarTab): void;
  onSelectSidebar(tab: SidebarTab): void;
  onCloseSidebar(): void;
  onResizeSidebar(width: number): void;
  onPreferenceChange(value: EditorPreferences): void;
  onActivate(documentId: string): void;
  onContentChange(documentId: string, content: DocumentContent): void;
  onTitleChange(documentId: string, title: string): void;
  onTitleBlur(documentId: string, title: string): void;
  onSelection(documentId: string, selection: Selection | null): void;
  onSaveTag(documentId: string, text: string, selection: Selection): Promise<void>;
  onOpenAnnotation(documentId: string, annotationId: string): void;
  onAnnotationPositions(documentId: string, positions: Record<string, number>): void;
  onEditAnnotation(item: Annotation, text: string): Promise<void>;
  onDeleteAnnotation(id: string): Promise<void>;
  onClearMemory(): Promise<void>;
  onQuit(): void;
  closing: boolean;
  children?: ReactNode;
}): React.JSX.Element {
  const chat=useChat(data.project.id,sidebarOpen&&sidebarTab==="hobbes",chatProps);
  const editors = useWritingPlace(data.project.id, active.id);
  const [hideStrike, setHideStrike] = useState(() => localStorage.getItem("hobbes.hideStrike") === "true");
  const toggleStrikeView = () => {
    localStorage.setItem("hobbes.hideStrike", String(!hideStrike));
    setHideStrike(!hideStrike);
  };
  const [navHidden, setNavHidden] = useState(() => localStorage.getItem("hobbes.hideNav") === "true");
  const [find, setFind] = useState<string | null>(null);
  const [immersive, setImmersive] = useState(false);
  const toggleImmersive = () => {
    const editor = editors.get(active.id);
    if (editor) keepWritingPlace(editor);
    setFind(null);
    setImmersive(!immersive);
  };
  useEffect(() => {
    if (saveStatus.state === "error") setImmersive(false);
  }, [saveStatus.state]);
  const closeFind = () => {
    setFind(null);
    editors.get(active.id)?.view.focus();
  };
  const openFind = () => {
    const input = document.querySelector<HTMLInputElement>(".find-text input");
    if (input) return input.select();
    const selection = window.getSelection();
    const selected = selection?.anchorNode?.parentElement?.closest(".manuscript") ? selection.toString() : "";
    setFind(selected.length <= 150 && !selected.includes("\n") ? selected : "");
  };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector(".model-settings, dialog:modal, .developer-overlay")) return;
      const overlay = Array.from(document.querySelectorAll(".story-overlay")).at(-1);
      if (overlay) {
        if (event.key === "Escape") overlay.querySelector<HTMLButtonElement>("[data-dismiss]")?.click();
        if (event.ctrlKey && !event.shiftKey && event.code === "KeyS") {
          event.preventDefault();
          overlay.querySelector<HTMLButtonElement>("[data-save]")?.click();
        }
        return;
      }
      if (event.ctrlKey && !event.shiftKey && event.code === "KeyS") {
        event.preventDefault();
        void onSave();
      }
      if (event.key === "F9") {
        event.preventDefault();
        if (!event.repeat) toggleImmersive();
      } else if (event.ctrlKey && event.code === "KeyF") {
        event.preventDefault();
        openFind();
      } else if (event.key === "Escape") {
        if (find !== null) closeFind();
        else if (immersive) toggleImmersive();
        else if (sidebarOpen) onCloseSidebar();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  });
  const title = data.storyInfo.title || data.project.title;
  return <div inert={closing} aria-busy={closing} className={`app-shell ${immersive ? "immersive" : ""} ${hideStrike ? "hide-strike" : ""} ${navHidden ? "nav-hidden" : ""} mode-${data.project.manuscriptMode} font-${preferences.font} size-${preferences.fontSize} line-${preferences.lineHeight} width-${preferences.width}`} style={{ "--sidebar-width": sidebarOpen ? `${sidebarWidth}px` : "0px" } as React.CSSProperties}>
    {!navHidden && <ChapterNav
      title={title}
      mode={data.project.manuscriptMode}
      documents={data.documents}
      activeId={active.id}
      hobbesActivity={{ cruise: cruiseStatus, stuck:{busy:chat.busy,activity:null}, review: reviewActivity, story: story.active }}
      onBack={onBack}
      onSelect={onSelectDocument}
      onCreate={onCreateDocument}
      onTrash={onTrashDocument}
    />}
    <main className="writing-space">
      <WritingHeader
        format={<FormatMenu current={() => editors.get(active.id)} hidden={hideStrike} toggle={toggleStrikeView} onImmerse={toggleImmersive} />}
        manuscriptMode={data.project.manuscriptMode}
        title={title}
        navHidden={navHidden}
        onToggleNav={() => {
          localStorage.setItem("hobbes.hideNav", String(!navHidden));
          setNavHidden(!navHidden);
        }}
        counts={counts}
        onSave={() => void onSave()}
        saveState={saveStatus.state}
        saveLabel={saveLabel}
        saveError={saveStatus.error}
        onFind={openFind}
        onImmerse={toggleImmersive}
        sidebarOpen={sidebarOpen}
        onOpenTools={() => sidebarOpen ? onCloseSidebar() : onOpenSidebar(sidebarTab)}
      />
      {immersive && <button className="tools-toggle exit-immersive" title="退出沉浸写作 (Esc)" aria-label="退出沉浸写作" onClick={toggleImmersive}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="M3 8h5V3m13 5h-5V3M3 16h5v5m13-5h-5v5"/>
        </svg>
      </button>}
      {find !== null && <FindText editors={editors} documents={data.documents} initial={find} onClose={closeFind} />}
      <ManuscriptFlow
        editors={editors}
        documents={data.documents}
        annotations={data.annotations}
        activeId={active.id}
        manuscriptMode={data.project.manuscriptMode}
        recoveryKey={recoveryKey}
        onActivate={onActivate}
        onChange={onContentChange}
        onTitleChange={onTitleChange}
        onTitleBlur={onTitleBlur}
        onSelection={onSelection}
        onSaveTag={onSaveTag}
        onOpenAnnotation={onOpenAnnotation}
        onAnnotationPositions={onAnnotationPositions}
      />
    </main>
    <RightSidebar
      hidden={immersive || !sidebarOpen}
      activeTab={sidebarTab}
      width={sidebarWidth}
      annotationCount={annotations.length}
      onSelect={onSelectSidebar}
      onClose={onCloseSidebar}
      onResize={onResizeSidebar}
    >{{
      tools: <WorkspaceTools story={story} onModelSettings={onOpenModelSettings} onQuit={onQuit} closing={closing} onSelect={onSelectSidebar} onStory={onOpenStory} onExport={onOpenExport} onTrash={onOpenTrash} onDeveloper={onOpenDeveloper} developerAvailable={developerAvailable} preferences={preferences} onPreferenceChange={onPreferenceChange} cruiseMode={cruiseMode} onCruiseMode={onCruiseMode} onCruiseInterval={onCruiseInterval} />,
      character: characterPanel,
      review: reviewPanel,
      library: libraryPanel,
      reader: <ReaderPanel story={story} />,
      characters: <GraphPanel kind="characters" story={story} documents={data.documents} />,
      plot: <GraphPanel kind="plot" story={story} documents={data.documents} />,
      annotations: <AnnotationPanel
        annotations={annotations}
        positions={annotationPositions[active.id] ?? {}}
        focusedId={focusedAnnotationId}
        onEdit={onEditAnnotation}
        onJump={({ documentId, anchor }) => {
          const editor = editors.get(documentId);
          if (!editor) return;
          const doc = editor.state.doc;
          const exact = anchor.to <= doc.content.size && doc.textBetween(anchor.from, anchor.to, "\n") === anchor.quote;
          const candidates = exact ? [anchor] : findRanges(doc, anchor.quote);
          if (candidates.length !== 1) {
            editor.view.domAtPos(Math.min(anchor.from, doc.content.size)).node.parentElement?.scrollIntoView({ block: "center" });
            return;
          }
          const { from, to } = candidates[0];
          const range = textRange(editor, from, to);
          window.scrollBy(0, range.getBoundingClientRect().top - window.innerHeight * 0.45);
          const highlight = new Highlight(range);
          CSS.highlights.set("annotation-quote", highlight);
          setTimeout(() => {
            if (CSS.highlights.get("annotation-quote") === highlight) CSS.highlights.delete("annotation-quote");
          }, 1800);
        }}
        onDelete={onDeleteAnnotation}
      />,
      hobbes: <ChatPanel chat={chat} locate={anchor=>{
        const editor=editors.get(anchor.documentId);
        if(!editor)return false;
        const doc=editor.state.doc;
        const ranges=anchor.to<=doc.content.size&&doc.textBetween(anchor.from,anchor.to,"\n")===anchor.quote?[anchor]:findRanges(doc,anchor.quote);
        if(ranges.length!==1)return false;
        const range=textRange(editor,ranges[0].from,ranges[0].to);
        window.scrollBy(0,range.getBoundingClientRect().top-window.innerHeight*.45);
        const highlight=new Highlight(range);
        CSS.highlights.set("annotation-quote",highlight);
        setTimeout(()=>{if(CSS.highlights.get("annotation-quote")===highlight)CSS.highlights.delete("annotation-quote");},1800);
        return true;
      }} />,
      memory: <ProjectMemoryPanel key={data.project.id} projectId={data.project.id} memory={data.memory} story={story} onClear={onClearMemory} />
    }}</RightSidebar>
    {children}
  </div>;
}
