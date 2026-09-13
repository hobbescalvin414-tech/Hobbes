export function WritingHeader({ manuscriptMode, title, counts, saveState, saveLabel, saveError, sidebarOpen, onOpenTools }: {
  manuscriptMode: "single" | "chapters";
  title: string;
  counts: { active: number; total: number };
  saveState: "saved" | "saving" | "error";
  saveLabel: string;
  saveError?: string;
  sidebarOpen: boolean;
  onOpenTools(): void;
}): React.JSX.Element {
  return <header className="document-header">
    <div className="document-heading-row">
      <span className="novel-title">{title || "未命名小说"}</span>
      <div className="writing-header-actions">
        <div className="writing-meta"><span>{manuscriptMode === "chapters" ? `本章 ${counts.active} 字 · ` : ""}全文 {counts.total} 字</span><span className={`save-state ${saveState}`} title={saveError}>{saveLabel}</span></div>
        <button className="tools-toggle" aria-label="打开功能侧边栏" aria-expanded={sidebarOpen} title="功能侧边栏" onClick={onOpenTools}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M15 4v16M18 8v4"/></svg>
        </button>
      </div>
    </div>
  </header>;
}
