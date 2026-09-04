import { useState } from "react";

export function CruiseIntervalDialog({ value, busy, onCancel, onSave }: {
  value: number;
  busy: boolean;
  onCancel(): void;
  onSave(minutes: number): void;
}): React.JSX.Element {
  const [minutes, setMinutes] = useState(String(value));
  const parsed = Number(minutes);
  const valid = Number.isInteger(parsed) && parsed > 0;
  return <div className="story-overlay" role="presentation">
    <section className="cruise-interval" role="dialog" aria-modal="true" aria-labelledby="cruise-interval-title">
      <h2 id="cruise-interval-title">巡航闹钟</h2>
      <p>上一轮全部巡航结束后，等待多久再允许下一轮开始。</p>
      <label>间隔（分钟）<input autoFocus type="number" min="1" step="1" value={minutes} onChange={(event) => setMinutes(event.target.value)} /></label>
      <div className="actions">
        <button disabled={busy} onClick={onCancel}>取消</button>
        <button disabled={busy || !valid} onClick={() => onSave(parsed)}>保存</button>
      </div>
    </section>
  </div>;
}
