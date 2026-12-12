import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Editor } from "@tiptap/react";
import type { Node } from "@tiptap/pm/model";
import type { Document } from "../../../domain/document";
import type { Editors } from "./useWritingPlace";

export function findRanges(doc: Node, query: string) {
  const matches: { from: number; to: number }[] = [];
  if (!query) return matches;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return;
    const text = node.textBetween(0, node.content.size, "", "\n");
    for (const match of text.matchAll(pattern)) {
      const from = pos + 1 + match.index;
      matches.push({ from, to: from + match[0].length });
    }
    return false;
  });
  return matches;
}

export function textRange(editor: Editor, from: number, to: number) {
  const start = editor.view.domAtPos(from, 1);
  const end = editor.view.domAtPos(to, -1);
  const range = new Range();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

export function FindText({ editors, documents, initial, onClose }: {
  editors: Editors;
  documents: Document[];
  initial: string;
  onClose(): void;
}) {
  const [query, setQuery] = useState(initial);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { input.current?.select(); }, []);

  const matches = useMemo(() => documents.flatMap(({ id }) => {
    const editor = editors.get(id);
    if (!editor || !query.trim()) return [];
    return findRanges(editor.state.doc, query).map(({ from, to }) => textRange(editor, from, to));
  }), [query, documents, editors]);
  const current = Math.min(index, matches.length - 1);
  const step = (offset: number) => {
    if (matches.length) setIndex((current + offset + matches.length) % matches.length);
  };
  useLayoutEffect(() => {
    const all = new Highlight();
    for (const match of matches) all.add(match);
    CSS.highlights.set("find-all", all);
    return () => { CSS.highlights.delete("find-all"); };
  }, [matches]);
  useLayoutEffect(() => {
    const hit = matches[current];
    if (!hit) return;
    CSS.highlights.set("find-current", new Highlight(hit));
    if (input.current === document.activeElement) {
      window.scrollBy(0, hit.getBoundingClientRect().top - window.innerHeight * 0.45);
    }
    return () => { CSS.highlights.delete("find-current"); };
  }, [matches, current]);

  return <div className="find-text" role="search" onMouseDown={(event) => {
    if (event.target !== input.current) event.preventDefault();
  }}>
    <input ref={input} autoFocus type="text" placeholder="查找正文" aria-label="查找正文" value={query}
      onChange={(event) => { setQuery(event.target.value); setIndex(0); }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
      }} />
    <span aria-live="polite">{query && (matches.length ? `${current + 1} / ${matches.length}` : "未找到")}</span>
    <button title="上一处 (Shift + Enter)" disabled={!matches.length} onClick={() => step(-1)}>↑</button>
    <button title="下一处 (Enter)" disabled={!matches.length} onClick={() => step(1)}>↓</button>
    <button title="关闭 (Esc)" onClick={onClose}>×</button>
  </div>;
}
