import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import type { GraphKind } from "../../../shared/story";

export type SidebarTab = "tools" | "annotations" | "hobbes" | "character" | "library" | "review" | "memory" | "reader" | GraphKind;

export const DEFAULT_SIDEBAR_WIDTH = 340;
export const MIN_SIDEBAR_WIDTH = 280;
export const MAX_SIDEBAR_WIDTH = 520;
export const SIDEBAR_CLOSE_THRESHOLD = 220;

type Props = {
  hidden: boolean;
  activeTab: SidebarTab;
  width: number;
  annotationCount: number;
  children: Partial<Record<SidebarTab, ReactNode>>;
  onSelect(tab: SidebarTab): void;
  onClose(): void;
  onResize(width: number): void;
};

export const titles: Record<Exclude<SidebarTab, "tools">, string> = {
  annotations: "批注", hobbes: "和 Hobbes 聊聊", review: "评稿", library: "文学资料", character: "人物报告", memory: "Memory",
  characters: "人物关系图", plot: "情节图", reader: "模拟读者"
};

export function RightSidebar({ hidden, activeTab, width, annotationCount, children, onSelect, onClose, onResize }: Props): React.JSX.Element {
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
    <aside hidden={hidden} className="right-sidebar" style={{ width }}>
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
        {activeTab !== "tools" && <div className="sidebar-heading">
          <button aria-label="返回全部功能" onClick={() => onSelect("tools")}>‹</button>
          <span>{titles[activeTab]}{activeTab === "annotations" && annotationCount > 0 ? ` ${annotationCount}` : ""}</span>
        </div>}
        {activeTab === "hobbes" && <div className="chat-header-tools" />}
        <button className="sidebar-close" aria-label="关闭侧边栏" onClick={onClose}>×</button>
      </header>
      <div key={activeTab} className={`sidebar-content tab-${activeTab}`} role="tabpanel">{children[activeTab]}</div>
    </aside>
  );
}
