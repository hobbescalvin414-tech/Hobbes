import type { Document } from "../../../domain/document";

export function ChapterNav({ title, documents, activeId, onBack, onSelect, onCreate, onTrash, onOpenTrash }: {
  title: string;
  documents: Document[];
  activeId: string;
  onBack(): void;
  onSelect(document: Document): void;
  onCreate(): void;
  onTrash(document: Document): void;
  onOpenTrash(): void;
}): React.JSX.Element {
  return <nav className="chapters">
    <button className="project-back" onClick={onBack}>所有项目</button>
    <h1>{title}</h1><p className="nav-label">章节</p>
    {documents.map((document) => <div className={document.id === activeId ? "chapter-row active" : "chapter-row"} key={document.id}>
      <button className="chapter" onClick={() => onSelect(document)}>{document.title || <span className="muted">未命名章节</span>}</button>
      <button className="chapter-trash" aria-label={`将${document.title || "未命名章节"}移到废稿箱`} disabled={documents.length <= 1} onClick={() => onTrash(document)}>×</button>
    </div>)}
    <button className="new-chapter" onClick={onCreate}>+新章节</button>
    <button className="open-trash" onClick={onOpenTrash}>废稿箱</button>
  </nav>;
}
