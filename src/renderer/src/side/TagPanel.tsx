import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Annotation, AuthorTag } from "../../../domain/annotation";
import type { AnchorLayout, Selection } from "../editor/Editor";

type Props = {
  documentId: string;
  annotations: Annotation[];
  layout: AnchorLayout;
  selection: Selection | null;
  focusKey: number;
  onAdd(text: string, selection: Selection): Promise<AuthorTag>;
  onAdded(tag: AuthorTag): void;
};

type TagItem =
  | { key: string; type: "tag"; annotation: Annotation; target: number; height: number }
  | { key: "draft"; type: "draft"; target: number; height: number };

export function TagPanel({ documentId, annotations, layout, selection, focusKey, onAdd, onAdded }: Props): React.JSX.Element {
  const [text, setText] = useState("");
  const [target, setTarget] = useState<Selection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [baseTop, setBaseTop] = useState(0);

  useEffect(() => {
    if (focusKey > 0 && selection) {
      setTarget(selection);
    }
  }, [focusKey]);

  useEffect(() => {
    if (target) input.current?.focus();
  }, [target]);

  useEffect(() => {
    setTarget(null);
    setText("");
  }, [documentId]);

  useLayoutEffect(() => {
    const update = (): void => {
      if (!list.current) return;
      const listTop = list.current.getBoundingClientRect().top + window.scrollY;
      setBaseTop(Math.max(0, layout.pageTop - listTop));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [layout.pageTop]);

  const placement = useMemo(() => {
    let bottom = 0;
    const items: TagItem[] = annotations.map((annotation) => ({
      key: annotation.id,
      type: "tag",
      annotation,
      target: baseTop + (layout.tops[annotation.id] ?? 0),
      height: 82 + Math.ceil((annotation.text.length + annotation.anchor.quote.length) / 18) * 22
    }));
    if (target && layout.selectionTop !== null) {
      items.push({
        key: "draft",
        type: "draft",
        target: baseTop + layout.selectionTop,
        height: 190
      });
    }
    const placed = items
      .sort((left, right) => left.target - right.target)
      .map((item) => {
        const top = Math.max(item.target, bottom + 12);
        bottom = top + item.height;
        return { ...item, top };
      });
    return { placed, bottom };
  }, [annotations, baseTop, layout.selectionTop, layout.tops, target]);

  const listHeight = Math.max(
    layout.height + baseTop,
    placement.bottom + 20,
    320
  );

  const add = async (): Promise<void> => {
    if (!text.trim() || !target) return;
    setBusy(true);
    setError(null);
    try {
      const tag = await onAdd(text, target);
      onAdded(tag);
      setText("");
      setTarget(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法保存标签");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="tag-panel">
      <div className="tag-list" ref={list} style={{ minHeight: listHeight }}>
        {annotations.length === 0 && !target ? (
          <p className="empty-note">还没有标签。你可以随时记录意图、疑问或提醒。</p>
        ) : (
          placement.placed.map((item) =>
            item.type === "draft" ? (
              <div className="tag-compose" key={item.key} style={{ top: item.top }}>
                <p className="tag-target">“{target?.quote}”</p>
                <textarea
                  ref={input}
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  placeholder="添加标签…"
                  rows={3}
                />
                <div className="actions">
                  <button
                    className="secondary"
                    onClick={() => {
                      setTarget(null);
                      setText("");
                      setError(null);
                    }}
                  >
                    取消
                  </button>
                  <button disabled={!text.trim() || busy} onClick={() => void add()}>
                    {busy ? "保存中…" : "保存标签"}
                  </button>
                </div>
                {error && <p className="error">{error}</p>}
              </div>
            ) : (
              <article className="tag-card" key={item.key} style={{ top: item.top }}>
                <p className="tag-kind">{item.annotation.kind === "author-intent" ? "作者意图" : item.annotation.kind === "ai-note" ? "AI 标注" : "标签"}</p>
                {item.annotation.anchor.quote && <p className="tag-quote">“{item.annotation.anchor.quote}”</p>}
                <p>{item.annotation.text}</p>
              </article>
            )
          )
        )}
      </div>
    </section>
  );
}
