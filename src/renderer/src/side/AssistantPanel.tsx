import type { ProjectMemorySnapshot } from "../../../domain/memory";
import type { StuckQuestion } from "../../../shared/stuck";
import type { StuckSaveResult } from "../../../shared/stuck";
import type { Selection } from "../editor/Editor";
import { StuckPanel } from "../stuck/StuckPanel";
import { ProjectMemoryPanel } from "../memory/ProjectMemoryPanel";

type Props = {
  open: boolean;
  documentId: string;
  projectId: string;
  memory: ProjectMemorySnapshot;
  selection: Selection | null;
  onToggle(): void;
  onStart(selection: Selection, difficulty: string, requestId: string, sessionId: string): Promise<StuckQuestion>;
  onSaved(result: StuckSaveResult): void;
  onMemoryChanged(memory: ProjectMemorySnapshot): void;
};

export function AssistantPanel({ open, documentId, projectId, memory, selection, onToggle, onStart, onSaved, onMemoryChanged }: Props): React.JSX.Element {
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
      <StuckPanel documentId={documentId} selection={selection} onStart={onStart} onSaved={onSaved} onMemoryChanged={onMemoryChanged} />
      <ProjectMemoryPanel projectId={projectId} memory={memory} onChange={onMemoryChanged} />
    </aside>
  );
}
