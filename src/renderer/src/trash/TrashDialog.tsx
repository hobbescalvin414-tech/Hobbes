import type { TrashedAnnotation } from "../../../domain/annotation";
import type { TrashedDocument } from "../../../domain/document";

export function TrashDialog({ documents, annotations, busyId, onClose, onRestoreDocument, onRestoreAnnotation }: {
  documents: TrashedDocument[];
  annotations: TrashedAnnotation[];
  busyId: string | null;
  onClose(): void;
  onRestoreDocument(document: TrashedDocument): void;
  onRestoreAnnotation(annotation: TrashedAnnotation): void;
}): React.JSX.Element {
  return <div className="story-overlay" role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <section className="trash-dialog" role="dialog" aria-modal="true" aria-labelledby="trash-title">
      <header>
        <div><p className="eyebrow">可恢复</p><h2 id="trash-title">废稿箱</h2></div>
        <button aria-label="关闭废稿箱" onClick={onClose}>×</button>
      </header>
      <p className="trash-hint">这里的章节不会计入全文字数，也不会发送给 Hobbes。恢复章节后，它的正文和批注会重新出现。</p>
      <TrashSection title="章节" empty="没有废稿章节。">
        {documents.map((document) => <article className="trash-row" key={document.id}>
          <div><strong>{document.title || "未命名章节"}</strong><small>{formatDeletedAt(document.deletedAt)}</small></div>
          <button disabled={busyId !== null} onClick={() => onRestoreDocument(document)}>{busyId === document.id ? "恢复中…" : "恢复"}</button>
        </article>)}
      </TrashSection>
      <TrashSection title="批注" empty="没有废稿批注。">
        {annotations.map((annotation) => <article className="trash-row" key={annotation.id}>
          <div><strong>{annotation.text}</strong><small>{annotation.anchor.quote ? `原文：“${annotation.anchor.quote}”` : formatDeletedAt(annotation.deletedAt)}</small></div>
          <button disabled={busyId !== null} onClick={() => onRestoreAnnotation(annotation)}>{busyId === annotation.id ? "恢复中…" : "恢复"}</button>
        </article>)}
      </TrashSection>
    </section>
  </div>;
}

function TrashSection({ title, empty, children }: { title: string; empty: string; children: React.ReactNode }): React.JSX.Element {
  const items = Array.isArray(children) ? children : [children];
  return <section className="trash-section"><h3>{title}</h3>{items.length === 0 ? <p className="trash-empty">{empty}</p> : children}</section>;
}

function formatDeletedAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "已移到废稿箱" : `移入时间 ${date.toLocaleString("zh-CN")}`;
}
