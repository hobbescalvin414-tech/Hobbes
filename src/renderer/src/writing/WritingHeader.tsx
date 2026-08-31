import type { EditorPreferences } from "../../../domain/preferences";
import { PreferenceSelect } from "./PreferenceSelect";

export function WritingHeader({ manuscriptMode, title, counts, saveState, saveLabel, saveError, annotationCount, preferences, onBack, onOpenStory, onOpenAnnotations, onOpenHobbes, onOpenTrash, onPreferenceChange }: {
  manuscriptMode: "single" | "chapters";
  title: string;
  counts: { active: number; total: number };
  saveState: "saved" | "saving" | "error";
  saveLabel: string;
  saveError?: string;
  annotationCount: number;
  preferences: EditorPreferences;
  onBack(): void;
  onOpenStory(): void;
  onOpenAnnotations(): void;
  onOpenHobbes(): void;
  onOpenTrash(): void;
  onPreferenceChange(value: EditorPreferences): void;
}): React.JSX.Element {
  return <header className="document-header">
    <div className="document-heading-row"><div>
      {manuscriptMode === "single" && <button className="project-back writing-back" onClick={onBack}>所有项目</button>}
      <button className="novel-title" onClick={onOpenStory}>{title || "未命名小说"}</button>
    </div><div className="writing-header-actions">
      <div className="writing-meta"><span>{manuscriptMode === "chapters" ? `本章 ${counts.active} 字 · ` : ""}全文 {counts.total} 字</span><span className={`save-state ${saveState}`} title={saveError}>{saveLabel}</span></div>
      <div className="sidebar-openers">
        <button onClick={onOpenAnnotations}>批注{annotationCount > 0 ? ` ${annotationCount}` : ""}</button>
        <button onClick={onOpenHobbes}>卡住了？</button>
        <button onClick={onOpenTrash}>废稿箱</button>
      </div>
    </div>
    </div>
    <div className="editor-toolbar" role="toolbar" aria-label="写作显示设置">
      <PreferenceSelect label="字体" value={preferences.font} options={[{ value: "serif", label: "华文中宋" }, { value: "system", label: "系统" }]} onChange={(font) => onPreferenceChange({ ...preferences, font })} />
      <PreferenceSelect label="字号" value={preferences.fontSize} options={[{ value: "small", label: "小" }, { value: "standard", label: "标准" }, { value: "large", label: "大" }]} onChange={(fontSize) => onPreferenceChange({ ...preferences, fontSize })} />
      <PreferenceSelect label="行距" value={preferences.lineHeight} options={[{ value: "compact", label: "紧凑" }, { value: "comfortable", label: "舒适" }, { value: "loose", label: "宽松" }]} onChange={(lineHeight) => onPreferenceChange({ ...preferences, lineHeight })} />
      <PreferenceSelect label="版心" value={preferences.width} options={[{ value: "narrow", label: "窄" }, { value: "standard", label: "标准" }, { value: "wide", label: "宽" }]} onChange={(width) => onPreferenceChange({ ...preferences, width })} />
    </div>
  </header>;
}
