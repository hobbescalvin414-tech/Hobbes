import { useState } from "react";
import { PreferenceSelect } from "../writing/PreferenceSelect";
import type { ProjectData } from "../../../domain/project";
import type { ExportManuscriptInput, ExportResult } from "../../../shared/export";

export function ExportDialog({ project, currentDocumentId, onClose, onExport }: {
  project: ProjectData;
  currentDocumentId: string;
  onClose(): void;
  onExport(input: ExportManuscriptInput): Promise<ExportResult>;
}): React.JSX.Element {
  const [format, setFormat] = useState<ExportManuscriptInput["format"]>("docx");
  const [scope, setScope] = useState("all");
  const [selected, setSelected] = useState<string[]>([currentDocumentId]);
  const [includeTitle, setIncludeTitle] = useState(false);
  const [includeStoryInfo, setIncludeStoryInfo] = useState(false);
  const [includeAnnotations, setIncludeAnnotations] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const chapters = project.project.manuscriptMode === "chapters";
  const submit = async (): Promise<void> => {
    setBusy(true); setError(null); setSaved(null);
    try {
      const result = await onExport({ projectId: project.project.id, format,
        documentIds: scope === "all" ? undefined : scope === "current" ? [currentDocumentId] : selected,
        includeTitle, includeStoryInfo, includeAnnotations });
      if (result.status === "saved") setSaved(result.fileName);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导出未完成，请重试。");
    } finally { setBusy(false); }
  };
  return <div className="story-overlay"><section className="story-info export-dialog" role="dialog" aria-modal="true" aria-label="导出稿件">
    <header><h2>导出稿件</h2><button onClick={onClose}>关闭</button></header>
    <fieldset disabled={busy}>
      <PreferenceSelect<ExportManuscriptInput["format"]> label="文件格式" value={format} options={[
        { value: "docx", label: "Word 文档（.docx）" }, { value: "markdown", label: "Markdown（.md）" }, { value: "text", label: "纯文本（.txt）" }
      ]} onChange={setFormat} />
      {chapters && <PreferenceSelect label="导出范围" value={scope} options={[
        { value: "all", label: "全部正文" }, { value: "current", label: "当前章节" }, { value: "selected", label: "选定章节" }
      ]} onChange={setScope} />}
      {scope === "selected" && <div className="export-chapters">{[...project.documents].sort((a, b) => a.order - b.order).map((document) => <label key={document.id} className="export-option">
        <input type="checkbox" checked={selected.includes(document.id)} onChange={(event) => setSelected((ids) => event.target.checked ? [...ids, document.id] : ids.filter((id) => id !== document.id))} />{document.title || "未命名章节"}
      </label>)}</div>}
      <p className="story-hint">默认只导出正文{chapters ? "和章节标题" : ""}，可另外附上：</p>
      <label className="export-option"><input type="checkbox" checked={includeTitle} onChange={(event) => setIncludeTitle(event.target.checked)} />小说标题</label>
      <label className="export-option"><input type="checkbox" checked={includeStoryInfo} onChange={(event) => setIncludeStoryInfo(event.target.checked)} />已保存的故事说明</label>
      <label className="export-option"><input type="checkbox" checked={includeAnnotations} onChange={(event) => setIncludeAnnotations(event.target.checked)} />作者批注（附录）</label>
    </fieldset>
    {error && <p className="error" role="alert">{error}</p>}
    {saved && <p role="status">已导出：{saved}</p>}
    <div className="actions"><button disabled={busy || (scope === "selected" && selected.length === 0)} onClick={() => void submit()}>{busy ? "正在导出…" : "选择位置并导出"}</button></div>
  </section></div>;
}
