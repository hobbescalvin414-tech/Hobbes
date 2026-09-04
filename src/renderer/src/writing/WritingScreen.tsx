import type { ReactNode } from "react";
import type { Annotation } from "../../../domain/annotation";
import type { Document, DocumentContent } from "../../../domain/document";
import type { MemoryDirectorySnapshot } from "../../../domain/memoryFiles";
import type { EditorPreferences } from "../../../domain/preferences";
import type { ProjectData } from "../../../domain/project";
import type { CruiseMode, CruiseStatusView } from "../../../domain/cruise";
import type { Selection } from "../editor/Editor";
import { ProjectMemoryPanel } from "../memory/ProjectMemoryPanel";
import type { SaveStatus } from "../saveQueue";
import { AnnotationPanel } from "../side/AnnotationPanel";
import { RightSidebar, type SidebarTab } from "../side/RightSidebar";
import { StuckPanel } from "../stuck/StuckPanel";
import type { StuckSessionController } from "../stuck/useStuckSession";
import { ChapterNav } from "./ChapterNav";
import { ManuscriptFlow } from "./ManuscriptFlow";
import { WritingHeader } from "./WritingHeader";

export function WritingScreen({ data, active, annotations, counts, saveStatus, saveLabel, preferences, cruiseMode, cruiseStatus, developerAvailable, sidebarOpen, sidebarTab, sidebarWidth, focusedAnnotationId, annotationPositions, stuck, recoveryKey, onBack, onCruiseMode, onCruiseInterval, onOpenDeveloper, onSelectDocument, onCreateDocument, onTrashDocument, onOpenTrash, onOpenStory, onOpenSidebar, onSelectSidebar, onCloseSidebar, onResizeSidebar, onPreferenceChange, onActivate, onContentChange, onTitleChange, onTitleBlur, onSelection, onSaveTag, onOpenAnnotation, onAnnotationPositions, onDeleteAnnotation, onMemoryChange, children }: {
  data: ProjectData;
  active: Document;
  annotations: Annotation[];
  counts: { active: number; total: number };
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
  stuck: StuckSessionController;
  recoveryKey(document: Document): string;
  onBack(): void;
  onCruiseMode(mode: CruiseMode): void;
  onCruiseInterval(): void;
  onOpenDeveloper(): void;
  onSelectDocument(document: Document): void;
  onCreateDocument(): void;
  onTrashDocument(document: Document): void;
  onOpenTrash(): void;
  onOpenStory(): void;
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
  onDeleteAnnotation(id: string): Promise<void>;
  onMemoryChange(memory: MemoryDirectorySnapshot): void;
  children?: ReactNode;
}): React.JSX.Element {
  return <div className={`app-shell mode-${data.project.manuscriptMode} font-${preferences.font} size-${preferences.fontSize} line-${preferences.lineHeight} width-${preferences.width}`} style={{ "--sidebar-width": sidebarOpen ? `${sidebarWidth}px` : "0px" } as React.CSSProperties}>
    <ChapterNav
      title={data.storyInfo.title || data.project.title}
      mode={data.project.manuscriptMode}
      documents={data.documents}
      activeId={active.id}
      cruiseMode={cruiseMode}
      cruiseStatus={cruiseStatus}
      developerAvailable={developerAvailable}
      onCruiseMode={onCruiseMode}
      onCruiseInterval={onCruiseInterval}
      onOpenDeveloper={onOpenDeveloper}
      onBack={onBack}
      onSelect={onSelectDocument}
      onCreate={onCreateDocument}
      onTrash={onTrashDocument}
      onOpenTrash={onOpenTrash}
    />
    <main className="writing-space">
      <WritingHeader
        manuscriptMode={data.project.manuscriptMode}
        title={data.storyInfo.title}
        counts={counts}
        saveState={saveStatus.state}
        saveLabel={saveLabel}
        saveError={saveStatus.error}
        annotationCount={annotations.length}
        preferences={preferences}
        onBack={onBack}
        onOpenStory={onOpenStory}
        onOpenAnnotations={() => onOpenSidebar("annotations")}
        onOpenHobbes={() => onOpenSidebar("hobbes")}
        onOpenTrash={onOpenTrash}
        onPreferenceChange={onPreferenceChange}
      />
      <ManuscriptFlow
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
    {sidebarOpen && <RightSidebar
      activeTab={sidebarTab}
      width={sidebarWidth}
      annotationCount={annotations.length}
      onSelect={onSelectSidebar}
      onClose={onCloseSidebar}
      onResize={onResizeSidebar}
    >{{
      annotations: <AnnotationPanel
        annotations={annotations}
        positions={annotationPositions[active.id] ?? {}}
        focusedId={focusedAnnotationId}
        onDelete={onDeleteAnnotation}
      />,
      hobbes: <StuckPanel session={stuck} />,
      memory: <ProjectMemoryPanel projectId={data.project.id} memory={data.memory} onChange={onMemoryChange} />
    }}</RightSidebar>}
    {children}
  </div>;
}
