import type { AuthorIntent } from "../../../domain/annotation";
import type { StuckQuestion } from "../../../shared/stuck";
import type { Selection } from "../editor/Editor";
import { StuckPanel } from "../stuck/StuckPanel";

type Props = {
  open: boolean;
  documentId: string;
  selection: Selection | null;
  onToggle(): void;
  onStart(selection: Selection, difficulty: string, requestId: string, sessionId: string): Promise<StuckQuestion>;
  onSaved(intent: AuthorIntent): void;
};

export function AssistantPanel({ open, documentId, selection, onToggle, onStart, onSaved }: Props): React.JSX.Element {
  if (!open) {
    return (
      <aside className="assistant-panel collapsed">
        <button className="panel-toggle" aria-label="展开 Hobbes 侧边栏" onClick={onToggle}>‹</button>
      </aside>
    );
  }

  return (
    <aside className="assistant-panel">
      <header className="assistant-header">
        <span>Hobbes</span>
        <button className="panel-toggle" aria-label="收起 Hobbes 侧边栏" onClick={onToggle}>›</button>
      </header>
      <StuckPanel documentId={documentId} selection={selection} onStart={onStart} onSaved={onSaved} />
    </aside>
  );
}
