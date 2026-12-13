import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ManuscriptMode, ProjectSummary, TrashedProject } from "../../../domain/project";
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

export function ProjectList({ projects, onChange, error, onOpen, onCreate, onModelSettings }: {
  projects: ProjectSummary[];
  onChange: Dispatch<SetStateAction<ProjectSummary[]>>;
  error: string | null;
  onOpen(id: string): Promise<void>;
  onModelSettings(): void;
  onCreate: Create;
}): React.JSX.Element {
  const [title, setTitle] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [reading, setReading] = useState(false);
  const [failure, setFailure] = useState("");
  const [trash, setTrash] = useState<TrashedProject[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const openTimer = useRef<number | undefined>(undefined);
  const cancelOpen = () => window.clearTimeout(openTimer.current);
  useEffect(() => cancelOpen, []);

  async function rename(project: ProjectSummary, value: string) {
    setEditing(null);
    const title = value.trim();
    if (!title || title === project.projectTitle) return;
    setFailure("");
    try {
      await window.hobbes.renameProject({ projectId: project.id, title });
      onChange(current => current.map(item => item.id === project.id ? { ...item, projectTitle: title } : item));
    } catch { setFailure("重命名失败"); }
  }

  async function remove(projectId: string) {
    setFailure("");
    try {
      await window.hobbes.trashProject({ projectId });
      onChange(current => current.filter(item => item.id !== projectId));
    } catch { setFailure("移入回收站失败"); }
  }
  const chooseFile = async () => {
    setFailure("");
    setReading(true);
    try {
      setPreview(await window.hobbes.previewImport());
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message.split("Error: ").at(-1)! : "无法读取文稿。");
    } finally { setReading(false); }
  };
  return <main className="project-list" onPointerDown={cancelOpen}><section>
    <header className="projects-header">
      <h1>Hobbes</h1>
      <button disabled={reading} onClick={() => void chooseFile()} title="Word (.docx) 或 Markdown (.md)">{reading ? "读取中…" : "导入作品"}</button>
    </header>
    <WritingHeatmap />
    {projects.map(project => <div className="project-row" key={project.id}>
      {editing === project.id ? <input autoFocus aria-label="小说名" maxLength={1000}
        defaultValue={project.projectTitle} onFocus={e => e.target.select()}
        onBlur={e => void rename(project, e.target.value)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") void rename(project, e.currentTarget.value);
          if (e.key === "Escape") setEditing(null);
        }} /> : <button className="project-open" disabled={reading} onClick={() => void onOpen(project.id)}
          onKeyDown={e => { if (e.key === "F2") setEditing(project.id); }}>
        <strong title="双击重命名" onClick={e => {
          e.stopPropagation();
          cancelOpen();
          openTimer.current = window.setTimeout(() => void onOpen(project.id), 400);
        }} onDoubleClick={() => { cancelOpen(); setEditing(project.id); }}>
          {project.projectTitle}
        </strong>
        <span title={new Date(project.updatedAt).toLocaleString("zh-CN")}>{project.manuscriptMode === "single" ? "全文" : "分章"} · {project.wordCount.toLocaleString()} 字 · {relativeDate(project.updatedAt)}</span>
      </button>}
      {editing !== project.id && <button className="project-rename" disabled={reading} title="重命名"
        aria-label={`重命名${project.projectTitle}`} onClick={() => setEditing(project.id)}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="m4 16 12-12 4 4-12 12-5 1 1-5Zm10-10 4 4" />
        </svg>
      </button>}
      <button className="project-remove" disabled={reading} title="移入回收站"
        aria-label={`将${project.projectTitle}移入回收站`} onClick={() => void remove(project.id)}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7" />
        </svg>
      </button>
    </div>)}
    <div className="create-project">
      <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="小说名" maxLength={1000} />
      <button disabled={reading} onClick={() => void onCreate("single", title)}>新建全文</button>
      <button disabled={reading} onClick={() => void onCreate("chapters", title)}>新建分章</button>
    </div>
    {(failure || error) && <p role="alert" className="error">{failure || error}</p>}
    <footer>
      <button onClick={onModelSettings}>模型与隐私</button>
      <button onClick={() => void window.hobbes.listTrashedProjects().then(setTrash).catch(() => setFailure("无法打开回收站"))}>回收站</button>
    </footer>
    {trash && <ProjectTrash items={trash} onChange={setTrash} onRestored={onChange} onClose={() => setTrash(null)} />}
    {preview && <Preview preview={preview} onCreate={onCreate} onCancel={() => {
      setPreview(null);
      void window.hobbes.cancelImport();
    }} />}
  </section></main>;
}

function ProjectTrash({ items, onChange, onRestored, onClose }: {
  items: TrashedProject[];
  onChange(items: TrashedProject[]): void;
  onRestored(projects: ProjectSummary[]): void;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [failure, setFailure] = useState("");
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function update(projectId: string, action: "restore" | "delete") {
    setFailure("");
    try {
      if (action === "restore") {
        await window.hobbes.restoreProject({ projectId });
        onRestored(await window.hobbes.listProjects());
      } else {
        await window.hobbes.deleteProject({ projectId });
        localStorage.removeItem("hobbes.place." + projectId);
      }
      setConfirm(null);
      onChange(items.filter(item => item.id !== projectId));
    } catch { setFailure(action === "restore" ? "恢复失败" : "删除失败"); }
  }
  return <dialog ref={dialog} className="story-info project-trash" aria-label="回收站" onCancel={onClose}>
    <header><h2>回收站</h2><button onClick={onClose} aria-label="关闭回收站">×</button></header>
    {!items.length && <p>回收站为空</p>}
    {items.map(item => <div key={item.id}>
      <strong title={item.projectTitle}>{item.projectTitle}</strong>
      <span>{relativeDate(item.deletedAt)}</span>
      {confirm === item.id ? <>
        <button className="destructive" onClick={() => void update(item.id, "delete")}>确认删除</button>
        <button onClick={() => setConfirm(null)}>取消</button>
      </> : <>
        <button onClick={() => void update(item.id, "restore")}>恢复</button>
        <button onClick={() => setConfirm(item.id)}>彻底删除</button>
      </>}
    </div>)}
    {failure && <p role="alert" className="error">{failure}</p>}
  </dialog>;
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
      <label>小说名<input value={title} maxLength={1000} onChange={(event) => setTitle(event.target.value)} /></label>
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
