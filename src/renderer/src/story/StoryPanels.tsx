import type { Document } from "../../../domain/document";
import type { GraphKind, MaintenanceInput } from "../../../shared/story";
import { titles } from "../side/RightSidebar";
import { GraphView } from "./GraphView";
import type { StorySession } from "./useStorySession";
import "./story.css";

function Running({ story }: { story: StorySession }) {
  return <div className="story-actions">
    <span role="status">{story.active === "reader" ? "正在阅读…" : `正在整理${titles[story.active!]}…`}</span>
    <button onClick={story.cancel}>取消</button>
  </div>;
}

export function Maintenance({ story, target }: { story: StorySession; target: MaintenanceInput["target"] }) {
  if (story.active) return <Running story={story} />;
  const missing = target !== "memory" && story.data?.section === target && !story.data.graph;
  const guidance = story.guidance[target] ?? "";
  const start = (mode: MaintenanceInput["mode"]) => void story.run({ target, mode, guidance: guidance.trim() || undefined });
  return <div className="story-maintenance">
    <input aria-label="整理意见" placeholder="整理重点（可选）" value={guidance}
      onChange={(event) => {
        const text = event.target.value;
        story.setGuidance((drafts) => ({ ...drafts, [target]: text }));
      }} />
    <div className="story-actions">
      {!missing && <button onClick={() => start("check")}>核对并整理</button>}
      {target !== "memory" && <button onClick={() => start("rebuild")}>{missing ? "生成" : "重新生成"}</button>}
    </div>
  </div>;
}

export function GraphPanel({ kind, story, documents }: { kind: GraphKind; story: StorySession; documents: Document[] }) {
  if (story.data?.section !== kind) return null;
  const { graph } = story.data;
  return <section className="story-panel">
    {graph ? <GraphView key={kind} graph={graph} documents={documents} /> : (
      <p>首次生成需通读全文，费用较高。</p>
    )}
    <Maintenance story={story} target={kind} />
  </section>;
}

export function ReaderPanel({ story }: { story: StorySession }) {
  if (story.data?.section !== "reader") return null;
  const { reader } = story.data;
  return <section className="story-panel">
    {reader ? <p>{new Date(reader.readAt).toLocaleString("zh-CN")} · {reader.progress}
      {reader.changed && <span> · 正文有更新</span>}
    </p> : <p>只读正文，记下感受和猜测。</p>}
    {story.active ? <Running story={story} /> : <div className="story-actions">
      <button onClick={() => void story.run({ target: "reader", mode: "continue" })}>{reader ? "继续阅读" : "开始阅读"}</button>
      {reader && <button onClick={() => void story.run({ target: "reader", mode: "restart" })}>清空笔记并重读</button>}
    </div>}
    {reader && <article className="reader-notes"><h3>阅读笔记</h3>{reader.notes}</article>}
  </section>;
}
