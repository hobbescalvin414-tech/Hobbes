import type { Document } from "../../../domain/document";
import { HobbesPortrait, type HobbesActivity } from "../hobbes/HobbesPortrait";

export function ChapterNav({ title, mode, documents, activeId, hobbesActivity, onBack, onSelect, onCreate, onTrash }: {
  title: string;
  mode: "single" | "chapters";
  documents: Document[];
  activeId: string;
  hobbesActivity: HobbesActivity;
  onBack(): void;
  onSelect(document: Document): void;
  onCreate(): void;
  onTrash(document: Document): void;
}): React.JSX.Element {
  return <nav className="chapters">
    <HobbesPortrait {...hobbesActivity} />
    <button className="project-back" onClick={onBack}>所有项目</button>
    <h1>{title}</h1>{mode === "chapters" && <p className="nav-label">章节</p>}
    {mode === "chapters" && documents.map((document) => <div className={document.id === activeId ? "chapter-row active" : "chapter-row"} key={document.id}>
      <button className="chapter" onClick={() => onSelect(document)}>{document.title || <span className="muted">未命名章节</span>}</button>
      <button className="chapter-trash" aria-label={`将${document.title || "未命名章节"}移到废稿箱`} disabled={documents.length <= 1} onClick={() => onTrash(document)}>×</button>
    </div>)}
    {mode === "chapters" && <button className="new-chapter" onClick={onCreate}>+新章节</button>}
  </nav>;
}
