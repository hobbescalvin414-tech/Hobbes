export function TrashConfirmDialog({ title, description, busy, onCancel, onConfirm }: {
  title: string;
  description: string;
  busy: boolean;
  onCancel(): void;
  onConfirm(): void;
}): React.JSX.Element {
  return <div className="story-overlay" role="presentation" onMouseDown={(event) => {
    if (!busy && event.target === event.currentTarget) onCancel();
  }}>
    <section className="trash-confirm" role="alertdialog" aria-modal="true" aria-labelledby="trash-confirm-title" aria-describedby="trash-confirm-description">
      <h2 id="trash-confirm-title">{title}</h2>
      <p id="trash-confirm-description">{description}</p>
      <div className="actions">
        <button className="secondary" data-dismiss disabled={busy} onClick={onCancel}>取消</button>
        <button className="destructive" disabled={busy} onClick={onConfirm}>{busy ? "正在移动…" : "移到废稿箱"}</button>
      </div>
    </section>
  </div>;
}
