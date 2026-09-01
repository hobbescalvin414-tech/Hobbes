import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";

export type SidebarTab = "annotations" | "hobbes" | "memory";

export const DEFAULT_SIDEBAR_WIDTH = 340;
export const MIN_SIDEBAR_WIDTH = 280;
export const MAX_SIDEBAR_WIDTH = 520;
export const SIDEBAR_CLOSE_THRESHOLD = 220;

type Props = {
  activeTab: SidebarTab;
  width: number;
  annotationCount: number;
  children: Partial<Record<SidebarTab, ReactNode>>;
  onSelect(tab: SidebarTab): void;
  onClose(): void;
  onResize(width: number): void;
};

const tabs: Array<{ id: SidebarTab; label: string }> = [
  { id: "annotations", label: "批注" },
  { id: "hobbes", label: "Hobbes" },
  { id: "memory", label: "Memory" }
];

export function RightSidebar({ activeTab, width, annotationCount, children, onSelect, onClose, onResize }: Props): React.JSX.Element {
  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    let latest = width;
    const move = (next: PointerEvent): void => {
      latest = Math.max(0, Math.min(MAX_SIDEBAR_WIDTH, startWidth + startX - next.clientX));
      onResize(latest);
    };
    const finish = (): void => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      if (latest < SIDEBAR_CLOSE_THRESHOLD) onClose();
      else onResize(Math.max(MIN_SIDEBAR_WIDTH, latest));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish, { once: true });
  };

  return (
    <aside className="right-sidebar" style={{ width }}>
      <div
        className="sidebar-resize"
        role="separator"
        aria-label="调整侧边栏宽度"
        aria-orientation="vertical"
        tabIndex={0}
        onPointerDown={startResize}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") onResize(Math.min(MAX_SIDEBAR_WIDTH, width + 20));
          if (event.key === "ArrowRight") {
            const next = width - 20;
            if (next < SIDEBAR_CLOSE_THRESHOLD) onClose();
            else onResize(next);
          }
        }}
      />
      <header className="sidebar-header">
        <div className="sidebar-tabs" role="tablist" aria-label="侧边栏">
          {tabs.map((tab) => (
            <button
              aria-selected={activeTab === tab.id}
              className={activeTab === tab.id ? "sidebar-tab active" : "sidebar-tab"}
              key={tab.id}
              onClick={() => onSelect(tab.id)}
              role="tab"
            >
              {tab.label}{tab.id === "annotations" && annotationCount > 0 ? ` ${annotationCount}` : ""}
            </button>
          ))}
        </div>
        <button className="sidebar-close" aria-label="关闭侧边栏" onClick={onClose}>×</button>
      </header>
      <div className={`sidebar-content tab-${activeTab}`} role="tabpanel">{children[activeTab]}</div>
    </aside>
  );
}
