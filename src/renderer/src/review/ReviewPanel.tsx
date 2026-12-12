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
      {session.result && <h2>修订「{session.result.title}」</h2>}
      <fieldset disabled={session.busy} className="review-options">
        {session.result ? <>
          <label htmlFor="review-feedback">修订意见</label>
          <textarea id="review-feedback" value={session.feedback} onChange={(event) => session.setFeedback(event.target.value)} placeholder="哪里读错了？还需考虑什么？" rows={4} />
          <p className="review-source">修订后保留原报告。</p>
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
          <label htmlFor="review-focus">评稿重点（可选）</label>
          <textarea id="review-focus" value={session.focus} onChange={(event) => session.setFocus(event.target.value)} placeholder="比如，结尾是否太仓促？" rows={3} />
        </>}
      </fieldset>
      <div className="actions">
        {session.busy
          ? <button className="secondary" onClick={session.cancel}>取消</button>
          : <button disabled={!session.canStart} onClick={() => void session.start()}>{session.result ? "修订报告" : "开始评稿"}</button>}
        {session.result && session.result.saved && <button className="secondary" onClick={session.discard}>结束</button>}
      </div>
      {session.activity && <p className="activity" role="status">{session.activity}</p>}
      {session.error && <p className="error" role="alert">{session.error}</p>}
      {session.result && !session.result.saved && <article className="review-result">
        <h3>{session.result.title}</h3>
        <p className="error">报告未保存，请在退出前重试。</p>
        <button disabled={session.saving} onClick={() => void session.saveResult()}>{session.saving ? "保存中…" : "重试保存"}</button>
        <ReviewSourceNote source={session.result.source} changed={session.sourceChanged} manuscriptMode={manuscriptMode} />
        <div className="review-content">{session.result.content}</div>
      </article>}
      <section className="review-history" aria-label="历史报告">
        <h3>历史报告{session.reports.length ? ` · ${session.reports.length}` : ""}</h3>
        {session.historyLoading && <p className="review-source" role="status">正在读取报告…</p>}
        {session.historyError && <p className="error">{session.historyError}<button className="secondary" onClick={() => void session.reloadHistory()}>重新读取</button></p>}
        {!session.historyLoading && !session.historyError && session.reports.length === 0 && <p className="review-source">暂无报告。</p>}
        {session.reports.map((report) => <details className="review-report" key={report.id} open={session.result?.sessionId === report.id}>
          <summary><span>{report.title}</span><time dateTime={report.createdAt}>{new Date(report.createdAt).toLocaleDateString("zh-CN")}</time></summary>
          <ReviewSourceNote source={report.source} changed={session.sourceHasChanges(report.source)} manuscriptMode={manuscriptMode} />
          <div className="review-content">{report.content}</div>
          <div className="actions review-report-actions">
            {session.result?.sessionId !== report.id && <button className="secondary" disabled={session.busy || Boolean(session.result && !session.result.saved)} onClick={() => {
              session.selectReport(report);
              requestAnimationFrame(() => document.getElementById("review-feedback")?.focus());
            }}>修订</button>}
            <button className="secondary" disabled={session.busy} onClick={() => {
              if (window.confirm(`删除报告「${report.title}」？`)) void session.removeReport(report.id);
            }}>删除报告</button>
          </div>
        </details>)}
      </section>
    </section>
  );
}

function ReviewSourceNote({ source, changed, manuscriptMode }: { source: ReviewSource; changed: boolean; manuscriptMode: ManuscriptMode }): React.JSX.Element {
  return <>
    <p className="review-source">稿件版本 · {new Date(source.capturedAt).toLocaleString("zh-CN")}{changed && " · 作品有更新"}</p>
    {manuscriptMode === "chapters" && <p className="review-source">{source.scope === "full" ? "全部正文" : source.documents?.map((document) => document.title || "未命名章节").join("、") || "当时选定的章节"}</p>}
  </>;
}
