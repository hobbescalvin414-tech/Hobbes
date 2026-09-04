import type { CruiseDisclosure } from "../../../domain/cruise";

export function CruiseConsentDialog({ disclosure, busy, onCancel, onConfirm }: {
  disclosure: CruiseDisclosure;
  busy: boolean;
  onCancel(): void;
  onConfirm(): void;
}): React.JSX.Element {
  return <div className="story-overlay" role="presentation">
    <section className="cruise-consent" role="dialog" aria-modal="true" aria-labelledby="cruise-consent-title">
      <h2 id="cruise-consent-title">开启安静巡航？</h2>
      <p>Hobbes 会在你保存正文并停顿后，使用 {disclosure.provider} / {disclosure.model} 安静整理 Project Memory。</p>
      <p><strong>会发送：</strong>{disclosure.sentData.join("、")}。</p>
      <p><strong>不会发送：</strong>{disclosure.excludedData.join("、")}。</p>
      <p>{disclosure.notice}</p>
      <div className="actions">
        <button disabled={busy} onClick={onCancel}>暂不开启</button>
        <button disabled={busy} onClick={onConfirm}>理解并开启</button>
      </div>
    </section>
  </div>;
}
