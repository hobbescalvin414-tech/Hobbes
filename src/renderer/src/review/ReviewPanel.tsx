import type { ManuscriptMode } from "../../../domain/project";
import type { ReviewSource } from "../../../shared/review";
import type { ReviewDocument, ReviewSessionController } from "./useReviewSession";
import { PreferenceSelect } from "../writing/PreferenceSelect";
import "./review.css";

type Props = {
  session: ReviewSessionController;
  documents: ReviewDocument[];
  manuscriptMode: ManuscriptMode;
};

export function ReviewPanel({ session, documents, manuscriptMode }: Props): React.JSX.Element {
  return (
    <section className="review-panel quiet-panel">
      <h2>评稿</h2>
      <p>{session.result ? `修订「${session.result.title}」` : "听Hobbes谈谈作品面对的问题"}</p>
      <fieldset disabled={session.busy} className="review-options">
        {session.result ? <>
          <label htmlFor="review-feedback">你希望这份报告怎样修改？</label>
          <textarea id="review-feedback" value={session.feedback} onChange={(event) => session.setFeedback(event.target.value)} placeholder="指出误读、补充你的意图，或告诉 Hobbes 哪部分需要重新考虑。" rows={4} />
          <p className="review-source">Hobbes 会结合原报告和你的意见修订，旧稿仍保留在历史中。</p>
        </> : <>
          {manuscriptMode === "chapters" && <>
            <PreferenceSelect label="评稿范围" value={session.scope} options={[
              { value: "full", label: "全部正文" }, { value: "current", label: "当前章节" }, { value: "selected", label: "选定章节" }
            ]} onChange={session.setScope} />
            {session.scope === "selected" && <div className="review-chapters">
              {documents.map((document, index) => <label key={document.id}>
                <input type="checkbox" checked={session.selectedIds.includes(document.id)} onChange={() => session.toggleDocument(document.id)} />
                {document.title || `第 ${index + 1} 章`}
              </label>)}
            </div>}
          </>}
          <label htmlFor="review-focus">想请 Hobbes 留意什么？（可选）</label>
          <textarea id="review-focus" value={session.focus} onChange={(event) => session.setFocus(event.target.value)} placeholder="也可以留空，让 Hobbes 自己判断。" rows={3} />
        </>}
      </fieldset>
      <div className="actions">
        {session.busy
          ? <button className="secondary" onClick={session.cancel}>取消审查</button>
          : <button disabled={!session.canStart} onClick={() => void session.start()}>{session.result ? "按意见修订报告" : "请 Hobbes 审一遍"}</button>}
        {session.result && session.result.saved && <button className="secondary" onClick={session.discard}>结束这次交流</button>}
      </div>
      {session.activity && <p className="activity" role="status">{session.activity}</p>}
      {session.error && <p className="error" role="alert">{session.error}</p>}
      {session.result && !session.result.saved && <article className="review-result">
        <h3>{session.result.title}</h3>
        <p className="error">报告已生成，但还没有保存成功。关闭应用前请重试保存。</p>
        <button disabled={session.saving} onClick={() => void session.saveResult()}>{session.saving ? "保存中…" : "重试保存报告"}</button>
        <ReviewSourceNote source={session.result.source} changed={session.sourceChanged} manuscriptMode={manuscriptMode} />
        <div className="review-content">{session.result.content}</div>
      </article>}
      <section className="review-history" aria-label="历史报告">
        <h3>历史报告{session.reports.length ? ` · ${session.reports.length}` : ""}</h3>
        {session.historyLoading && <p className="review-source" role="status">正在读取报告…</p>}
        {session.historyError && <p className="error">{session.historyError}<button className="secondary" onClick={() => void session.reloadHistory()}>重新读取</button></p>}
        {!session.historyLoading && !session.historyError && session.reports.length === 0 && <p className="review-source">审查完成后，报告会保存在这里。</p>}
        {session.reports.map((report) => <details className="review-report" key={report.id} open={session.result?.sessionId === report.id}>
          <summary><span>{report.title}</span><time dateTime={report.createdAt}>{new Date(report.createdAt).toLocaleDateString("zh-CN")}</time></summary>
          <ReviewSourceNote source={report.source} changed={session.sourceHasChanges(report.source)} manuscriptMode={manuscriptMode} />
          <div className="review-content">{report.content}</div>
          <div className="actions review-report-actions">
            {session.result?.sessionId !== report.id && <button className="secondary" disabled={session.busy || Boolean(session.result && !session.result.saved)} onClick={() => {
              session.selectReport(report);
              requestAnimationFrame(() => document.getElementById("review-feedback")?.focus());
            }}>修订这份报告</button>}
            <button className="secondary" disabled={session.busy} onClick={() => {
              if (window.confirm(`删除报告「${report.title}」？正文、批注和 Memory 不会改变。`)) void session.removeReport(report.id);
            }}>删除报告</button>
          </div>
        </details>)}
      </section>
    </section>
  );
}

function ReviewSourceNote({ source, changed, manuscriptMode }: { source: ReviewSource; changed: boolean; manuscriptMode: ManuscriptMode }): React.JSX.Element {
  return <>
    <p className="review-source">基于 {new Date(source.capturedAt).toLocaleString("zh-CN")} 的已保存版本{changed ? "；此后作品已有修改。" : "。"}</p>
    {manuscriptMode === "chapters" && <p className="review-source">{source.scope === "full" ? "全部正文" : source.documents?.map((document) => document.title || "未命名章节").join("、") || "当时选定的章节"}</p>}
  </>;
}
