import { useEffect, useRef, useState } from "react";
import type { CharacterReport, CharacterRequest, CharacterResult } from "../../../domain/characterReport";
import type { Selection } from "../editor/Editor";
import { presentStuckError } from "../stuck/presentation";
import "../review/review.css";
import "./character.css";

const initial = { name: "", aliases: "", moment: "", perspective: "self" as CharacterRequest["perspective"], until: undefined as CharacterRequest["until"] };

export function useCharacterReports(projectId: string | null, visible: boolean, flush: (id: string) => Promise<void>) {
  const [draft, setDraft] = useState(initial);
  const [reports, setReports] = useState<CharacterResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef("");
  const generation = useRef(0);

  function cancel() {
    const requestId = pending.current;
    pending.current = "";
    if (requestId) void window.hobbes.cancelCharacter({ requestId }).catch(() => undefined);
    setBusy(false);
  }

  useEffect(() => {
    setDraft(initial);
    setReports([]);
    setError("");
    setBusy(false);
    return () => {
      generation.current++;
      if (pending.current) void window.hobbes.cancelCharacter({ requestId: pending.current }).catch(() => undefined);
      pending.current = "";
    };
  }, [projectId]);

  useEffect(() => {
    if (!visible || !projectId) return;
    const token = generation.current;
    void window.hobbes.characterHistory({ projectId }).then(history => {
      if (generation.current === token) setReports(history);
    }).catch(() => {
      if (generation.current === token) setError("历史报告读取失败。");
    });
  }, [projectId, visible]);

  async function start() {
    if (!projectId || pending.current) return;
    const requestId = crypto.randomUUID();
    pending.current = requestId;
    setBusy(true);
    setError("");
    try {
      await flush(projectId);
      if (pending.current !== requestId) return;
      const result = await window.hobbes.startCharacter({
        ...draft, projectId, requestId, aliases: draft.aliases.split(/[,，、]/u).map(s => s.trim()).filter(Boolean)
      });
      if (pending.current !== requestId || result.report.projectId !== projectId) return;
      generation.current++;
      setReports(old => [result, ...old.filter(r => r.report.id !== result.report.id)]);
    } catch (cause) {
      if (pending.current === requestId) {
        const detail = cause instanceof Error ? cause.message.replace(/^.*?Error: /u, "") : "";
        setError(presentStuckError(cause, /^[\u4e00-\u9fff]/u.test(detail)
          ? detail : "生成失败，请检查人物名、别名和模型设置。"));
      }
    } finally {
      if (pending.current === requestId) {
        pending.current = "";
        setBusy(false);
      }
    }
  }

  async function retry(id: string) {
    if (!projectId) return;
    const token = generation.current;
    try {
      const result = await window.hobbes.saveCharacter({ projectId, id });
      if (token !== generation.current) return;
      generation.current++;
      setReports(old => old.map(r => r.report.id === id ? result : r));
      setError("");
    } catch {
      if (token === generation.current) setError("保存失败，报告仍在本次会话中。");
    }
  }
  return { draft, setDraft, reports, busy, error, start, cancel, retry };
}

const action = { witness: "亲历", action: "行动或台词", belief: "当时的看法", tell: "转告", reader: "旁白" };

function Passages({ report }: { report: CharacterReport }) {
  const { source, request } = report;
  const last = source.documents.at(-1)!;
  return <>
    <p className="review-source">{request.perspective === "self" ? "本人自述 · AI 重述" : "沿着原文读 · AI 解读"} · {request.moment || "最后可确认的时刻"}</p>
    <p className="review-source">稿件快照 · {new Date(source.capturedAt).toLocaleString("zh-CN")} · {request.limited ? `截至第 ${last.chapter} 章第 ${last.endParagraph} 段选区末尾` : "读到稿末"}</p>
    {report.passages.map((passage, index) => {
      const refs = passage.evidence.map(id => report.evidence[id - 1]);
      const onlyReader = refs.some(r => r.readerOnly);
      return <details key={index} className="character-passage">
        <summary title="查看当时原句">
          {onlyReader && <small>读者旁证</small>}
          {passage.inference && <small>Hobbes 推测</small>}
          {passage.text} <small>依据</small>
        </summary>
        {refs.map((ref, i) => {
          const event = report.events[ref.event];
          const doc = source.documents[event.chapter - 1];
          return <blockquote key={i}>
            {event.quote}
            <footer>{ref.readerOnly ? "读者旁证" : event.kind === "tell" ? "人物得知 · 转告" : action[event.kind]} · 第 {event.chapter} 章第 {event.paragraph} 段 · 版本 {doc.revision}</footer>
          </blockquote>;
        })}
      </details>;
    })}
  </>;
}

export function CharacterPanel({ session, selection, documentId }: {
  session: ReturnType<typeof useCharacterReports>; selection: Selection | null; documentId: string
}) {
  const { draft, setDraft, busy, reports } = session;
  return <section className="review-panel quiet-panel character-panel">
    <fieldset className="review-options" disabled={busy}>
      <label>人物名<input maxLength={120} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
      <label>别名<input placeholder="可选，用顿号分隔" value={draft.aliases} onChange={e => setDraft({ ...draft, aliases: e.target.value })} /></label>
      <label>视角<select value={draft.perspective} onChange={e => setDraft({ ...draft, perspective: e.target.value === "reading" ? "reading" : "self" })}>
        <option value="self">本人自述</option><option value="reading">沿着原文读</option>
      </select></label>
      <label>讲述时刻<input placeholder="默认取最后可确认的时刻" maxLength={300} value={draft.moment} onChange={e => setDraft({ ...draft, moment: e.target.value })} /></label>
      <p className="review-source">{draft.until ? "读到选段末尾 · " + draft.until.quote.slice(-45) : "默认读到稿末。选中正文可指定截止位置。"}</p>
      {draft.until && <button onClick={() => setDraft({ ...draft, until: undefined })}>恢复读到稿末</button>}
      {selection && <button onClick={() => setDraft({ ...draft, until: { ...selection, documentId } })}>到这里为止</button>}
    </fieldset>
    {busy ? <div role="status">正在核对经历、撰写报告… <button onClick={session.cancel}>取消</button></div>
      : <button disabled={!draft.name.trim()} onClick={() => void session.start()}>生成人物报告</button>}
    {session.error && <p role="alert">{session.error}</p>}
    {reports.length > 0 && <section className="review-history" aria-label="人物报告历史">
      {reports.map(({ report, saved }, index) => <details key={report.id} className="review-report" open={index === 0}>
        <summary><span>{report.request.name} · {report.request.moment || (report.request.perspective === "self" ? "本人自述" : "沿着原文读")}</span>
          <time>{new Date(report.createdAt).toLocaleString("zh-CN")}{!saved && " · 未保存"}</time></summary>
        {!saved && <button onClick={() => void session.retry(report.id)}>重试保存</button>}
        <Passages report={report} />
      </details>)}
    </section>}
  </section>;
}
