export function RecoveryDialog({ title, busy, error, onResolve, onBack }: {
  title: string;
  busy: boolean;
  error: string | null;
  onResolve(action: "use-recovery" | "discard-recovery"): void;
  onBack?(): void;
}): React.JSX.Element {
  return <div className="story-overlay">
    <section className="story-info" role="dialog" aria-modal="true" aria-label="恢复正文">
      <h2>{title ? `“${title}”版本冲突` : "正文版本冲突"}</h2>
      <p>本地修改已备份。请选择要保留的版本。</p>
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        {onBack && <button disabled={busy} onClick={onBack}>返回所有项目</button>}
        <button disabled={busy} onClick={() => onResolve("discard-recovery")}>保留已存版本</button>
        <button disabled={busy} onClick={() => onResolve("use-recovery")}>使用本地版本</button>
      </div>
    </section>
  </div>;
}
