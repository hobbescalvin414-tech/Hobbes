import { useEffect, useMemo, useState } from "react";
import type { DeveloperLogEvent, DeveloperLogSource } from "../../../domain/developerLog";
import type { JsonValue } from "../../../shared/json";

const sourceLabels: Record<DeveloperLogSource, string> = {
  runtime: "Agent", activity:"操作", retrieval:"检索",
  scheduler: "调度",
  reasoning: "思考"
};

export function DeveloperPanel({ projectId, onClose }: { projectId: string; onClose(): void }): React.JSX.Element {
  const [profile,setProfile] = useState<{ id: string; text: string }>();
  const [visible,setEvents] = useState<DeveloperLogEvent[]>([]);
  const [source,setSource] = useState<DeveloperLogSource | "all">("all");
  const [selected,setSelected] = useState<DeveloperLogEvent>();
  const [issues,setIssues] = useState(false);
  const [search,setSearch] = useState("");
  const [invocationId,track] = useState<string>();
  const [pages,setPages] = useState<number[]>([]);
  const [next,setNext] = useState<number>();
  const [development,setDevelopment] = useState(false);
  const [state,setState] = useState("");
  const [notice,setNotice] = useState("");
  const [exporting,setExporting] = useState(false);
  const filter = useMemo(()=>({projectId,source:source==="all"?undefined:source,issues,search:search.trim(),invocationId}),
    [projectId,source,issues,search,invocationId]);
  const reset = () => { setPages([]); setSelected(undefined); setNotice(""); };
  const before = pages.at(-1);

  useEffect(() => {
    let active = true;
    let serial = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      timer = undefined;
      const ticket = ++serial;
      void window.hobbes.getDeveloperLog({...filter,before}).then(snapshot=>{
        if (!active || ticket !== serial) return;
        setEvents(snapshot.events);
        setNext(snapshot.next);
        setDevelopment(!!snapshot.development);
        setState(filter.source==="reasoning" ? "仅本次运行" : snapshot.persistent ? "本地记录中 · 最长 90 天" : "日志库不可用 · 仅保留最近 500 条");
      }).catch(()=>{ if (active && ticket === serial) setState("日志读取失败"); });
    };
    setEvents([]);
    setNext(undefined);
    timer = setTimeout(refresh,filter.search ? 250 : 0);
    const stop = window.hobbes.onDeveloperLog(event=>{
      if (!before && event.projectId===projectId && !timer) timer = setTimeout(refresh,800);
    });
    return ()=>{ active=false; clearTimeout(timer); stop(); };
  },[filter,before,projectId]);

  useEffect(() => {
    const close = (event: KeyboardEvent): void => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);

  const operation = selected?.detail && typeof selected.detail==="object" && !Array.isArray(selected.detail)
    ? selected.detail.operationId : null;
  return <div className="developer-overlay" role="dialog" aria-modal="true" aria-label="开发者日志">
    <section className="developer-panel">
      <header>
        <h2>工作日志</h2><span className="log-state" role="status">{notice || state}</span>
        <button type="button" aria-label="关闭开发者日志" onClick={onClose}>×</button>
      </header>
      <nav className="developer-filters" aria-label="日志分类">
        {(["all","activity","runtime","scheduler","retrieval","reasoning"] as const).filter(value=>value!=="reasoning" || development).map((value) => <button
          type="button"
          className={source === value ? "active" : ""}
          key={value}
          onClick={() => { reset(); setSource(value); }}
        >{value === "all" ? "全部" : sourceLabels[value]}</button>)}
        <input type="search" maxLength={200} value={search} aria-label="搜索日志" placeholder="任务、编号、日期或关键词" onChange={e=>{ reset(); setSearch(e.target.value); }}/>
        <button className={issues?"active":""} onClick={()=>{ reset(); setIssues(!issues); }}>只看异常</button>
        {invocationId && <button className="active" onClick={()=>{ reset(); track(undefined); }}>退出追踪 ×</button>}
        <button disabled={!before} onClick={()=>{ setSelected(undefined); setPages(pages.slice(0,-1)); }}>上一页</button>
        <button disabled={!next} onClick={()=>{ if(next){ setSelected(undefined); setPages([...pages,next]); } }}>下一页</button>
        {source!=="reasoning" && <button disabled={exporting || !visible.length} onClick={async()=>{
          setExporting(true);
          try {
            const count = await window.hobbes.exportDeveloperLog(filter);
            setNotice(count===null?"":`已导出 ${count} 条`);
          } catch { setNotice("导出失败，请选择新的文件名"); }
          finally { setExporting(false); }
        }}>{exporting?"导出中…":"导出筛选结果"}</button>}
      </nav>
      {development ? <details>
        <summary onClick={() => void window.hobbes.authorProfile?.({ projectId,action:"inspect" })
          .then(value => setProfile({id:projectId,text:JSON.stringify(value,null,2)}))
          .catch(() => setProfile(undefined))}>本书 USER.md 与观察依据</summary>
        <pre style={{maxHeight:"30vh",overflow:"auto"}}>{profile?.id === projectId ? profile.text : ""}</pre>
      </details> : <div/>}
      <div className="developer-body">
        <ol className="developer-events">
          {visible.length === 0 && <li className="developer-empty">暂无日志</li>}
          {visible.map((event) => <li key={event.id}>
            <button type="button" className={selected?.id === event.id ? "active" : ""} onClick={() => setSelected(event)}>
              <time>{formatTime(event.occurredAt)}</time>
              <span className={`developer-source source-${event.source}`}>{sourceLabels[event.source]}</span>
              <strong>{event.summary}</strong>
              {event.invocationId && <small>{shortId(event.invocationId)}</small>}
              {event.level !== "info" && <span className={`developer-level ${event.level}`}>{event.level}</span>}
            </button>
          </li>)}
        </ol>
        <aside className="developer-detail">
          {selected && <>
            <h3>{selected.summary}</h3>
            {selected.invocationId && !invocationId && <button className="log-track" onClick={()=>{
              reset(); setSource("all"); setSearch(""); setIssues(false); track(selected.invocationId);
            }}>追踪本次任务</button>}
            {typeof operation==="string" && search!==operation && <button className="log-track" onClick={()=>{
              reset(); setSource("all"); setSearch(operation); setIssues(false); track(undefined);
            }}>查看关联操作</button>}
            <dl>
              <dt>时间</dt><dd>{new Date(selected.occurredAt).toLocaleString()}</dd>
              <dt>事件</dt><dd>{selected.kind}</dd>
              {selected.invocationId && <><dt>Invocation</dt><dd>{selected.invocationId}</dd></>}
              {selected.requestId && <><dt>Request</dt><dd>{selected.requestId}</dd></>}
            </dl>
            {reasoningText(selected) && <section className="developer-reasoning">
              <h4>模型思考</h4>
              <pre>{reasoningText(selected)}</pre>
            </section>}
            {selected.detail !== undefined && <section>
              <h4>结构化详情</h4>
              <pre>{JSON.stringify(withoutReasoning(selected.detail), null, 2)}</pre>
            </section>}
          </>}
        </aside>
      </div>
    </section>
  </div>;
}

function formatTime(value: string): string {
  return new Date(value).toLocaleString("zh-CN", { month:"2-digit",day:"2-digit",hour12:false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function shortId(value: string): string {
  return value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
}

function reasoningText(event: DeveloperLogEvent): string | null {
  if (!event.detail || typeof event.detail !== "object" || Array.isArray(event.detail)) return null;
  return typeof event.detail.reasoningContent === "string" ? event.detail.reasoningContent : null;
}

function withoutReasoning(detail: JsonValue): JsonValue {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return detail;
  return Object.fromEntries(Object.entries(detail).filter(([key]) => key !== "reasoningContent"));
}
