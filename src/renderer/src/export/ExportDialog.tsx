import { useState } from "react";
import { PreferenceSelect } from "../writing/PreferenceSelect";
import type { ProjectData } from "../../../domain/project";
import type { ExportManuscriptInput, ExportResult } from "../../../shared/export";
import "./export.css";

const formatKey = "hobbes.export.format";
function lastFormat(): ExportManuscriptInput["format"] {
  const saved = localStorage.getItem(formatKey);
  return saved === "markdown" || saved === "text" ? saved : "docx";
}

export function ExportDialog({ project, currentDocumentId, onClose, onExport }: {
  project: ProjectData;
  currentDocumentId: string;
  onClose(): void;
  onExport(input: ExportManuscriptInput): Promise<ExportResult>;
}): React.JSX.Element {
  const [format, setFormat] = useState(lastFormat);
  const [scope, setScope] = useState("all");
  const [selected, setSelected] = useState(() => new Set([currentDocumentId]));
  const [includeTitle, setIncludeTitle] = useState(false);
  const [includeStoryInfo, setIncludeStoryInfo] = useState(false);
  const [includeAnnotations, setIncludeAnnotations] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const chapters = project.project.manuscriptMode === "chapters";
  const documents = [...project.documents].sort((a, b) => a.order - b.order);
  const toggle = (id: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(id);
    else next.delete(id);
    setSelected(next);
  };
  const submit = async (): Promise<void> => {
    setBusy(true); setError(null); setSaved(null);
    try {
      const result = await onExport({ projectId: project.project.id, format,
        documentIds: scope === "all" ? undefined : scope === "current" ? [currentDocumentId] : [...selected],
        includeTitle, includeStoryInfo, includeAnnotations });
      if (result.status === "saved") {
        setSaved(result.fileName);
        localStorage.setItem(formatKey, format);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导出未完成，请重试。");
    } finally { setBusy(false); }
  };
  return <div className="story-overlay"><section className="story-info export-dialog" role="dialog" aria-modal="true" aria-label="导出稿件">
    <header><h2>导出稿件</h2><button data-dismiss disabled={busy} onClick={onClose}>关闭</button></header>
    <fieldset disabled={busy}>
      <PreferenceSelect<ExportManuscriptInput["format"]> label="文件格式" value={format} options={[
        { value: "docx", label: "Word 文档（.docx）" }, { value: "markdown", label: "Markdown（.md）" }, { value: "text", label: "纯文本（.txt）" }
      ]} onChange={setFormat} />
      {chapters && <PreferenceSelect label="导出范围" value={scope} options={[
        { value: "all", label: "全部正文" }, { value: "current", label: "当前章节" }, { value: "selected", label: "选定章节" }
      ]} onChange={setScope} />}
      {scope === "selected" && <>
        <div className="export-summary">
          <span>已选 {selected.size} / {documents.length} 章</span>
          <button disabled={selected.size === documents.length} onClick={() => setSelected(new Set(documents.map(({ id }) => id)))}>全选</button>
          <button disabled={!selected.size} onClick={() => setSelected(new Set())}>清空</button>
        </div>
        <div className="export-chapters">{documents.map(({ id, title }, index) => <label key={id} className="export-option">
          <input type="checkbox" checked={selected.has(id)} onChange={(event) => toggle(id, event.target.checked)} />
          {title || `未命名章节 ${index + 1}`}
          {id === currentDocumentId && <small>当前</small>}
        </label>)}</div>
      </>}
      <p className="story-hint">附加内容（可选）</p>
      <label className="export-option"><input type="checkbox" checked={includeTitle} onChange={(event) => setIncludeTitle(event.target.checked)} />小说标题</label>
      <label className="export-option"><input type="checkbox" checked={includeStoryInfo} onChange={(event) => setIncludeStoryInfo(event.target.checked)} />已保存的故事说明</label>
      <label className="export-option"><input type="checkbox" checked={includeAnnotations} onChange={(event) => setIncludeAnnotations(event.target.checked)} />作者批注（附录）</label>
    </fieldset>
    {error && <p className="error" role="alert">{error}</p>}
    {saved && <div className="export-summary" role="status">
      <span>已导出 {saved}</span>
      <button onClick={() => void window.hobbes.revealExport().catch(() => setError("无法打开文件夹。"))}>打开所在文件夹</button>
    </div>}
    <div className="actions"><button disabled={busy || (scope === "selected" && !selected.size)} onClick={() => void submit()}>{busy ? "正在导出…" : "选择位置并导出"}</button></div>
  </section></div>;
}
