import { useEffect, useState, type ReactNode } from "react";

export function WritingHeader({ format, onSave, navHidden, onToggleNav, manuscriptMode, title, counts, saveState, saveLabel, saveError, sidebarOpen, onFind, onImmerse, onOpenTools }: {
  format: ReactNode;
  navHidden: boolean;
  onToggleNav(): void;
  manuscriptMode: "single" | "chapters";
  title: string;
  counts: { active: number; total: number; selected: number };
  saveState: "saved" | "saving" | "error";
  saveLabel: string;
  saveError?: string;
  sidebarOpen: boolean;
  onSave(): void;
  onFind(): void;
  onImmerse(): void;
  onOpenTools(): void;
}): React.JSX.Element {
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (saveState !== "saving") { setWaiting(false); return; }
    const timer = setTimeout(() => setWaiting(true), 900);
    return () => clearTimeout(timer);
  }, [saveState]);
  return <header className="document-header">
    <div className="document-heading-row">
      <button className="tools-toggle" title={navHidden ? "展开目录" : "收起目录"} aria-expanded={!navHidden} onClick={onToggleNav}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="3" y="4" width="18" height="16"/><path d="M9 4v16"/></svg>
      </button>
      <span className="novel-title" title={title}>{title || "未命名小说"}</span>
      <div className="writing-header-actions">
        <div className="writing-meta"><span>{counts.selected > 0 && `选中 ${counts.selected} 字 · `}{manuscriptMode === "chapters" ? `本章 ${counts.active} 字 · ` : ""}全文 {counts.total} 字</span><button className={`save-state ${saveState}`} title={saveError || "保存正文和章名 (Ctrl + S)"} onClick={onSave}>
          {saveState === "saving" && !waiting ? "" : saveLabel}{saveState === "error" && " · 重试"}
        </button></div>
        {format}
        <button className="tools-toggle" title="查找正文 (Ctrl + F)" onClick={onFind}>
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6"/></svg>
        </button>
        <button className="tools-toggle immerse" title="沉浸写作 (F9)" aria-label="沉浸写作" onClick={onImmerse}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M7 10h10M7 14h7"/>
          </svg>
        </button>
        <button className="tools-toggle" aria-label={sidebarOpen ? "收起功能侧边栏" : "打开功能侧边栏"} aria-expanded={sidebarOpen} title="功能侧边栏" onClick={onOpenTools}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="3" y="4" width="18" height="16"/><path d="M15 4v16M18 8v4"/></svg>
        </button>
      </div>
    </div>
  </header>;
}
