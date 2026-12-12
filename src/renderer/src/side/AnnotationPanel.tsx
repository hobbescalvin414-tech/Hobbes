import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Annotation } from "../../../domain/annotation";
import { NoteDialog } from "../editor/NoteDialog";

type Props = {
  annotations: Annotation[];
  positions: Record<string, number>;
  focusedId: string | null;
  onJump(item: Annotation): void;
  onEdit(item: Annotation, text: string): Promise<void>;
  onDelete(id: string): Promise<void>;
};

export function AnnotationPanel({ annotations, positions, focusedId, onJump, onEdit, onDelete }: Props): React.JSX.Element {
  const canvas = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<Annotation | null>(null);
  const [viewportOffset, setViewportOffset] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [expandedAnnotations, setExpandedAnnotations] = useState<ReadonlySet<string>>(() => new Set());
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const handledFocusedId = useRef<string | null>(null);

  useLayoutEffect(() => {
    const update = (): void => {
      if (!canvas.current) return;
      setViewportOffset(window.scrollY + canvas.current.getBoundingClientRect().top);
      setViewportHeight(canvas.current.getBoundingClientRect().height);
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [annotations.length]);

  useLayoutEffect(() => {
    if (!canvas.current) return;
    const measured: Record<string, number> = {};
    for (const card of canvas.current.querySelectorAll<HTMLElement>("[data-annotation-id]")) {
      const id = card.dataset.annotationId;
      if (id) measured[id] = card.getBoundingClientRect().height;
    }
    setHeights((current) => {
      const ids = Object.keys(measured);
      if (ids.length === Object.keys(current).length && ids.every((id) => current[id] === measured[id])) return current;
      return measured;
    });
  }, [annotations, expandedAnnotations, expandedGroup, viewportOffset]);

  const placement = useMemo(() => {
    const sorted = [...annotations].sort((left, right) =>
      (positions[left.id] ?? Number.MAX_SAFE_INTEGER) - (positions[right.id] ?? Number.MAX_SAFE_INTEGER)
    );
    const located = sorted.map((annotation, index) => ({
      annotation,
      target: (positions[annotation.id] ?? viewportOffset + 20 + index * 96) - viewportOffset
    }));
    const above = located.filter((item) => item.target < 8).map((item) => item.annotation);
    const visible = located.filter((item) => item.target >= 8 && item.target <= viewportHeight - 24);
    const groups: Array<{ items: Annotation[]; target: number; pinned: boolean }> = [];
    if (above.length > 0) groups.push({ items: above, target: 8, pinned: true });
    for (const item of visible) {
      const current = groups.at(-1);
      const previous = current?.items.at(-1);
      if (current && previous && !current.pinned && annotationsAreNear(previous, item.annotation, positions)) {
        current.items.push(item.annotation);
      } else {
        groups.push({ items: [item.annotation], target: item.target, pinned: false });
      }
    }
    let bottom = -2;
    return groups.map(({ items, target }) => {
      const id = items.map((annotation) => annotation.id).join(":");
      let expandedOffset = 0;
      const cards = items.map((annotation, index) => {
        const estimatedHeight = expandedAnnotations.has(annotation.id) ? 118 : 76;
        const height = heights[annotation.id] ?? estimatedHeight;
        const result = { annotation, height, stackOffset: index * 10, expandedOffset };
        expandedOffset += height + 10;
        return result;
      });
      const expandedHeight = Math.max(0, expandedOffset - 10);
      const stackedHeight = Math.max(...cards.map((card) => card.height + card.stackOffset));
      const top = Math.max(target, bottom + 10);
      const expanded = expandedGroup === id;
      bottom = top + (expanded ? expandedHeight : stackedHeight);
      return { id, items, cards, top, expanded, height: expanded ? expandedHeight : stackedHeight };
    });
  }, [annotations, expandedAnnotations, expandedGroup, heights, positions, viewportHeight, viewportOffset]);

  useEffect(() => {
    if (!focusedId) {
      handledFocusedId.current = null;
      return;
    }
    if (handledFocusedId.current === focusedId) return;
    const group = placement.find((item) => item.items.some((annotation) => annotation.id === focusedId));
    if (!group) return;
    handledFocusedId.current = focusedId;
    if (group.items.length > 1) setExpandedGroup(group.id);
    setExpandedAnnotations((current) => {
      if (current.has(focusedId)) return current;
      const next = new Set(current);
      next.add(focusedId);
      return next;
    });
  }, [focusedId, placement]);

  if (annotations.length === 0) {
    return <section className="sidebar-empty"><p>选中正文，右键添加批注。</p></section>;
  }

  return (
    <div className="annotation-canvas" ref={canvas}>
      {editing && <NoteDialog quote={editing.anchor.quote} initial={editing.text} onSave={(text) => onEdit(editing, text)} onClose={() => setEditing(null)} />}
      {placement.map((group) => (
        <div
          className={`annotation-stack${group.items.length > 1 ? " grouped" : ""}${group.expanded ? " expanded" : ""}`}
          key={group.id}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setExpandedGroup(null); }}
          onFocus={() => setExpandedGroup(group.id)}
          onMouseEnter={() => setExpandedGroup(group.id)}
          onMouseLeave={(event) => { if (!event.currentTarget.matches(":focus-within")) setExpandedGroup(null); }}
          style={{ top: group.top, height: group.height }}
        >
          {group.items.length > 1 && <span className="annotation-stack-count">{group.items.length}</span>}
          {group.cards.map(({ annotation, stackOffset, expandedOffset }, index) => {
            const isCollapsed = !expandedAnnotations.has(annotation.id);
            return (
              <article
                className={`annotation-card${focusedId === annotation.id ? " focused" : ""}${isCollapsed ? " collapsed" : ""}`}
                data-annotation-id={annotation.id}
                key={annotation.id}
                style={{
                  "--expanded-offset": `${expandedOffset}px`,
                  "--stack-offset": `${stackOffset}px`,
                  "--stack-z": group.cards.length - index
                } as React.CSSProperties}
              >
                <div className="annotation-card-header">
                  <button
                    className="annotation-toggle"
                    aria-label={isCollapsed ? "展开批注" : "收起批注"}
                    aria-expanded={!isCollapsed}
                    onClick={() => setExpandedAnnotations((current) => {
                      const next = new Set(current);
                      if (next.has(annotation.id)) next.delete(annotation.id);
                      else next.add(annotation.id);
                      return next;
                    })}
                  >
                    {isCollapsed ? "›" : "⌄"}
                  </button>
                  <button className="annotation-summary" title="定位原文" onClick={() => onJump(annotation)}>
                    <span>{annotation.anchor.quote ? `“${annotation.anchor.quote}”` : "批注"}</span>
                  </button>
                  <button className="annotation-edit" aria-label="编辑批注" onClick={() => setEditing(annotation)}>编辑</button>
                  <button className="annotation-delete" aria-label="将批注移到废稿箱" title="移到废稿箱" onClick={() => void onDelete(annotation.id)}>×</button>
                </div>
                <p className="annotation-body">{annotation.text}</p>
              </article>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function annotationsAreNear(left: Annotation, right: Annotation, positions: Record<string, number>): boolean {
  const screenDistance = Math.abs((positions[right.id] ?? 0) - (positions[left.id] ?? 0));
  const rangeDistance = left.documentId === right.documentId
    ? Math.max(0, Math.max(left.anchor.from, right.anchor.from) - Math.min(left.anchor.to, right.anchor.to))
    : Number.POSITIVE_INFINITY;
  return screenDistance <= 72 || rangeDistance <= 24;
}
