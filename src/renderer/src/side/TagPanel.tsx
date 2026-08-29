import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Annotation } from "../../../domain/annotation";
import type { AnchorLayout } from "../editor/Editor";

type Props = {
  open: boolean;
  annotations: Annotation[];
  layout: AnchorLayout;
  onToggle(): void;
  onDelete(id: string): Promise<void>;
};

export function TagPanel({ open, annotations, layout, onToggle, onDelete }: Props): React.JSX.Element {
  const list = useRef<HTMLDivElement>(null);
  const [baseTop, setBaseTop] = useState(0);

  useLayoutEffect(() => {
    const update = (): void => {
      if (!list.current) return;
      const listTop = list.current.getBoundingClientRect().top + window.scrollY;
      setBaseTop(Math.max(0, layout.pageTop - listTop));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [layout.pageTop, open]);

  const placement = useMemo(() => {
    let bottom = 0;
    const placed = [...annotations]
      .sort((left, right) => (layout.tops[left.id] ?? 0) - (layout.tops[right.id] ?? 0))
      .map((annotation) => {
        const target = baseTop + (layout.tops[annotation.id] ?? 0);
        const top = Math.max(target, bottom + 12);
        const lines = Math.ceil((annotation.text.length + annotation.anchor.quote.length) / 18);
        bottom = top + 66 + lines * 22;
        return { annotation, top };
      });
    return { placed, bottom };
  }, [annotations, baseTop, layout.tops]);

  if (!open) {
    return (
      <aside className="tag-lane collapsed">
        <button className="panel-toggle" aria-label="展开批注栏" onClick={onToggle}>‹</button>
      </aside>
    );
  }

  const listHeight = Math.max(layout.height + baseTop, placement.bottom + 20, 320);

  return (
    <aside className="tag-lane">
      <header className="tag-header">
        <button className="panel-toggle" aria-label="收起批注栏" onClick={onToggle}>›</button>
      </header>
      <div className="tag-list" ref={list} style={{ minHeight: listHeight }}>
        {placement.placed.map(({ annotation, top }) => (
          <article className="tag-card" key={annotation.id} style={{ top }}>
            <button
              className="tag-delete"
              aria-label="删除批注"
              title="删除"
              onClick={() => void onDelete(annotation.id)}
            >
              ×
            </button>
            {annotation.anchor.quote && <p className="tag-quote">“{annotation.anchor.quote}”</p>}
            <p>{annotation.text}</p>
          </article>
        ))}
      </div>
    </aside>
  );
}
