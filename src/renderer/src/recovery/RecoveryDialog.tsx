export function RecoveryDialog({ onResolve }: {
  onResolve(action: "use-recovery" | "discard-recovery"): void;
}): React.JSX.Element {
  return <div className="story-overlay"><section className="story-info" role="dialog" aria-label="恢复正文"><h2>发现保存分叉</h2><p>你的本地正文已安全保存为恢复副本。</p><div className="actions"><button onClick={() => onResolve("discard-recovery")}>保留已存版本</button><button onClick={() => onResolve("use-recovery")}>使用本地版本</button></div></section></div>;
}
