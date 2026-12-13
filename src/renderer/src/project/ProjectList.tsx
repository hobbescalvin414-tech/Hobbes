import { useEffect, useRef, useState } from "react";
import type { ManuscriptMode, ProjectSummary } from "../../../domain/project";
import type { ImportPreview } from "../../../shared/ipc";
import { WritingHeatmap } from "./WritingHeatmap";
import "./projects.css";

function relativeDate(value: string) {
  const date = new Date(value);
  const today = new Date();
  if (Date.now() - date.getTime() < 60_000) return "刚刚";
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === today.toDateString()) return "今天 " + time;
  today.setDate(today.getDate() - 1);
  return date.toDateString() === today.toDateString() ? "昨天 " + time : date.toLocaleDateString("zh-CN");
}

type Create = (template: ManuscriptMode, title: string, importId?: string) => Promise<void>;

export function ProjectList({ projects, error, onOpen, onCreate, onModelSettings }: {
  projects: ProjectSummary[];
  error: string | null;
  onOpen(id: string): Promise<void>;
  onModelSettings(): void;
  onCreate: Create;
}): React.JSX.Element {
  const [title, setTitle] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [reading, setReading] = useState(false);
  const [failure, setFailure] = useState("");
  const chooseFile = async () => {
    setFailure("");
    setReading(true);
    try {
      setPreview(await window.hobbes.previewImport());
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message.split("Error: ").at(-1)! : "无法读取文稿。");
    } finally { setReading(false); }
  };
  return <main className="project-list"><section>
    <header className="projects-header">
      <h1>Hobbes</h1>
      <button disabled={reading} onClick={() => void chooseFile()} title="Word (.docx) 或 Markdown (.md)">{reading ? "读取中…" : "导入作品"}</button>
    </header>
    <WritingHeatmap />
    {projects.map((project) => <button className="project-row" key={project.id} disabled={reading} onClick={() => void onOpen(project.id)}>
      <strong>{project.novelTitle || project.projectTitle || "未命名项目"}</strong>
      <span title={new Date(project.updatedAt).toLocaleString("zh-CN")}>{project.manuscriptMode === "single" ? "全文" : "分章"} · {project.wordCount.toLocaleString()} 字 · {relativeDate(project.updatedAt)}</span>
    </button>)}
    <div className="create-project">
      <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="项目名" maxLength={1000} />
      <button disabled={reading} onClick={() => void onCreate("single", title)}>新建全文</button>
      <button disabled={reading} onClick={() => void onCreate("chapters", title)}>新建分章</button>
    </div>
    {(failure || error) && <p role="alert" className="error">{failure || error}</p>}
    <button className="project-model-settings" onClick={onModelSettings}>模型与隐私</button>
    {preview && <Preview preview={preview} onCreate={onCreate} onCancel={() => {
      setPreview(null);
      void window.hobbes.cancelImport();
    }} />}
  </section></main>;
}

function Preview({ preview, onCreate, onCancel }: { preview: ImportPreview; onCreate: Create; onCancel(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(preview.title);
  const [split, setSplit] = useState(preview.chapters.length > 1);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const words = split ? preview.chapters.reduce((sum, chapter) => sum + chapter.words, 0) : preview.words;
  return <dialog ref={dialog} className="story-info import-preview" onCancel={onCancel} aria-label="导入作品">
    <form onSubmit={(event) => {
      event.preventDefault();
      void onCreate(split ? "chapters" : "single", title.trim() || preview.title, preview.id);
    }}>
      <header><h2>导入作品</h2><span>{words.toLocaleString()} 字</span></header>
      <label>项目名<input value={title} maxLength={1000} onChange={(event) => setTitle(event.target.value)} /></label>
      {preview.chapters.length > 0 && <label className="import-split">
        <input type="checkbox" checked={split} onChange={(event) => setSplit(event.target.checked)} />
        按标题分章（{preview.chapters.length} 章）
      </label>}
      <div className="import-sample">{split ? preview.chapters.map((chapter, i) =>
        <div key={i}><span>{chapter.title}</span><small>{chapter.words.toLocaleString()} 字</small></div>
      ) : preview.excerpt}</div>
      <div className="actions"><button type="button" onClick={onCancel}>取消</button><button type="submit">导入为新作品</button></div>
    </form>
  </dialog>;
}
