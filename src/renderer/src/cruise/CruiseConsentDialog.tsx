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
      <p>停笔后，Hobbes 会用 {disclosure.provider} / {disclosure.model} 在后台阅读已保存的正文。</p>
      <p><strong>会发送：</strong>{disclosure.sentData.join("、")}。</p>
      <p><strong>不会发送：</strong>{disclosure.excludedData.join("、")}。</p>
      <p>{disclosure.notice}</p>
      <div className="actions">
        <button data-dismiss disabled={busy} onClick={onCancel}>取消</button>
        <button disabled={busy} onClick={onConfirm}>开启巡航</button>
      </div>
    </section>
  </div>;
}
