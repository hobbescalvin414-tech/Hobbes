import type { CruiseDisclosure } from "../../../domain/cruise";

export function CruiseConsentDialog({ disclosure, busy, onCancel, onConfirm }: {
  disclosure: CruiseDisclosure;
  busy: boolean;
  onCancel(): void;
  onConfirm(): void;
}): React.JSX.Element {
  return <div className="story-overlay" role="presentation">
    <section className="cruise-consent" role="dialog" aria-modal="true" aria-labelledby="cruise-consent-title">
      <h2 id="cruise-consent-title">唤醒 Hobbes？</h2>
      <p>停笔后用 <span title={disclosure.baseURL}>{disclosure.model}</span> 阅读本作，按量计费。</p>
      <div className="actions">
        <button data-dismiss disabled={busy} onClick={onCancel}>取消</button>
        <button disabled={busy} onClick={onConfirm}>开启巡航</button>
      </div>
    </section>
  </div>;
}
