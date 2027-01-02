import { useEffect, useMemo, useState } from "react";
import type { DeveloperLogEvent, DeveloperLogSource } from "../../../domain/developerLog";
import type { JsonValue } from "../../../shared/json";

const sourceLabels: Record<DeveloperLogSource, string> = {
  runtime: "Agent",
  scheduler: "调度",
  reasoning: "思考"
};

export function DeveloperPanel({ projectId, onClose }: { projectId: string; onClose(): void }): React.JSX.Element {
  const [profile,setProfile] = useState<{ id: string; text: string }>();
  const [events, setEvents] = useState<DeveloperLogEvent[]>([]);
  const [source, setSource] = useState<DeveloperLogSource | "all">("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void window.hobbes.getDeveloperLog({ projectId }).then((snapshot) => {
      if (active) setEvents(snapshot.events);
    });
    const stop = window.hobbes.onDeveloperLog((event) => {
      setEvents((current) => {
        const belongs = event.projectId === projectId || Boolean(
          event.invocationId && current.some((item) => item.invocationId === event.invocationId)
        );
        return belongs && !current.some((item) => item.id === event.id) ? [...current, event] : current;
      });
    });
    return () => { active = false; stop(); };
  }, [projectId]);

  useEffect(() => {
    const close = (event: KeyboardEvent): void => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);

  const visible = useMemo(() => events.filter((event) => source === "all" || event.source === source).reverse(), [events, source]);
  const selected = events.find((event) => event.id === selectedId) ?? null;

  return <div className="developer-overlay" role="dialog" aria-modal="true" aria-label="开发者日志">
    <section className="developer-panel">
      <header>
        <h2>工作日志</h2>
        <button type="button" aria-label="关闭开发者日志" onClick={onClose}>×</button>
      </header>
      <nav className="developer-filters" aria-label="日志分类">
        {(["all", "runtime", "scheduler", "reasoning"] as const).map((value) => <button
          type="button"
          className={source === value ? "active" : ""}
          key={value}
          onClick={() => setSource(value)}
        >{value === "all" ? "全部" : sourceLabels[value]}</button>)}
      </nav>
      <details>
        <summary onClick={() => void window.hobbes.authorProfile?.({ projectId,action:"inspect" })
          .then(value => setProfile({id:projectId,text:JSON.stringify(value,null,2)}))
          .catch(() => setProfile(undefined))}>本书 USER.md 与观察依据</summary>
        <pre style={{maxHeight:"30vh",overflow:"auto"}}>{profile?.id === projectId ? profile.text : ""}</pre>
      </details>
      <div className="developer-body">
        <ol className="developer-events">
          {visible.length === 0 && <li className="developer-empty">暂无日志</li>}
          {visible.map((event) => <li key={event.id}>
            <button type="button" className={selectedId === event.id ? "active" : ""} onClick={() => setSelectedId(event.id)}>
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
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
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
