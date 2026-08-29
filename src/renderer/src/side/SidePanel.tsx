import type { Annotation, AuthorIntent, AuthorTag } from "../../../domain/annotation";
import type { StuckQuestion } from "../../../shared/stuck";
import type { AnchorLayout, Selection } from "../editor/Editor";
import { StuckPanel } from "../stuck/StuckPanel";
import { TagPanel } from "./TagPanel";

export type SideMode = "tags" | "stuck";

type Props = {
  mode: SideMode;
  focusTag: number;
  documentId: string;
  annotations: Annotation[];
  layout: AnchorLayout;
  selection: Selection | null;
  onMode(mode: SideMode): void;
  onAddTag(text: string, selection: Selection): Promise<AuthorTag>;
  onStartStuck(selection: Selection): Promise<StuckQuestion>;
  onAdded(annotation: Annotation): void;
};

export function SidePanel({
  mode,
  focusTag,
  documentId,
  annotations,
  layout,
  selection,
  onMode,
  onAddTag,
  onStartStuck,
  onAdded
}: Props): React.JSX.Element {
  const saveIntent = (intent: AuthorIntent): void => {
    onAdded(intent);
    onMode("tags");
  };

  return (
    <aside className="side-panel">
      <header className="side-tabs">
        <button className={mode === "tags" ? "active" : ""} onClick={() => onMode("tags")}>标签</button>
        <button className={mode === "stuck" ? "active" : ""} onClick={() => onMode("stuck")}>Stuck?</button>
      </header>
      {mode === "tags" ? (
        <TagPanel
          documentId={documentId}
          annotations={annotations}
          layout={layout}
          selection={selection}
          focusKey={focusTag}
          onAdd={onAddTag}
          onAdded={onAdded}
        />
      ) : (
        <StuckPanel
          documentId={documentId}
          selection={selection}
          onStart={onStartStuck}
          onSaved={saveIntent}
        />
      )}
    </aside>
  );
}
