import type { Document } from "../../../domain/document";
import type { CruiseMode, CruiseStatusView } from "../../../domain/cruise";

export function ChapterNav({ title, mode, documents, activeId, cruiseMode, cruiseStatus, developerAvailable, onCruiseMode, onCruiseInterval, onOpenDeveloper, onBack, onSelect, onCreate, onTrash, onOpenTrash }: {
  title: string;
  mode: "single" | "chapters";
  documents: Document[];
  activeId: string;
  cruiseMode: CruiseMode;
  cruiseStatus: CruiseStatusView | null;
  developerAvailable: boolean;
  onCruiseMode(mode: CruiseMode): void;
  onCruiseInterval(): void;
  onOpenDeveloper(): void;
  onBack(): void;
  onSelect(document: Document): void;
  onCreate(): void;
  onTrash(document: Document): void;
  onOpenTrash(): void;
}): React.JSX.Element {
  return <nav className="chapters">
    <section className="hobbes-home" aria-label="Hobbes 状态">
      <div className="hobbes-image-slot" data-resource="hobbes-cruise-image">
        <span aria-hidden="true">H</span>
      </div>
      <p>{cruiseStatus?.label ?? "Hobbes 正在打盹。"}</p>
      <label className="cruise-controls">
        <span>巡航</span>
        <select aria-label="巡航模式" value={cruiseMode} onChange={(event) => onCruiseMode(event.target.value as CruiseMode)}>
          <option value="off">关闭</option>
          <option value="quiet">安静巡航</option>
        </select>
        <button type="button" className="cruise-clock" aria-label="设置巡航间隔" title="设置巡航间隔" onClick={onCruiseInterval}>◷</button>
      </label>
    </section>
    <button className="project-back" onClick={onBack}>所有项目</button>
    <h1>{title}</h1>{mode === "chapters" && <p className="nav-label">章节</p>}
    {mode === "chapters" && documents.map((document) => <div className={document.id === activeId ? "chapter-row active" : "chapter-row"} key={document.id}>
      <button className="chapter" onClick={() => onSelect(document)}>{document.title || <span className="muted">未命名章节</span>}</button>
      <button className="chapter-trash" aria-label={`将${document.title || "未命名章节"}移到废稿箱`} disabled={documents.length <= 1} onClick={() => onTrash(document)}>×</button>
    </div>)}
    {mode === "chapters" && <button className="new-chapter" onClick={onCreate}>+新章节</button>}
    <button className="open-trash" onClick={onOpenTrash}>废稿箱</button>
    {developerAvailable && <button className="open-developer" onClick={onOpenDeveloper}>开发者日志</button>}
  </nav>;
}
