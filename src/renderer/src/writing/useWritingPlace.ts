import { useLayoutEffect, useRef } from "react";
import type { Editor } from "@tiptap/react";

export type Editors = Map<string, Editor>;

// Keep the cursor, or the line being read, in place when the text reflows.
export function keepWritingPlace(editor: Editor) {
  const { view, state } = editor;
  const cursor = () => view.coordsAtPos(state.selection.head).top;
  const top = cursor();
  if (top > 0 && top < window.innerHeight) {
    view.focus();
    requestAnimationFrame(() => window.scrollBy(0, cursor() - Math.max(top, 110)));
    return;
  }
  const { left, width } = view.dom.getBoundingClientRect();
  const line = document.caretPositionFromPoint(left + width / 2, window.innerHeight / 2);
  const before = line?.getClientRect();
  if (before) requestAnimationFrame(() => {
    const after = line?.getClientRect();
    if (after) window.scrollBy(0, after.top - before.top);
  });
}

export function useWritingPlace(projectId: string, activeId: string) {
  const editors = useRef<Editors>(new Map()).current;
  const current = useRef(activeId);
  current.current = activeId;

  useLayoutEffect(() => {
    const key = "hobbes.place." + projectId;
    const saved = localStorage.getItem(key);
    let ready = false;
    const frame = requestAnimationFrame(() => {
      ready = true;
      const place = saved && JSON.parse(saved);
      const id = place && editors.has(place.id) ? place.id : current.current;
      const editor = editors.get(id);
      if (!editor || document.querySelector(".story-overlay")) return;
      if (place?.id === id) {
        editor.commands.setTextSelection(Math.min(editor.state.doc.content.size - 1, place.cursor));
        window.scrollTo(0, place.scroll);
      } else {
        window.scrollTo(0, 0);
      }
      const rect = editor.view.coordsAtPos(editor.state.selection.head);
      if (rect.top > 50 && rect.bottom < window.innerHeight) editor.view.focus();
    });
    // Store positions only, never manuscript text.
    const remember = () => {
      const id = current.current;
      const editor = editors.get(id);
      if (!ready || !editor || editor.isDestroyed) return;
      localStorage.setItem(key, JSON.stringify({ id, cursor: editor.state.selection.head, scroll: window.scrollY }));
    };
    window.addEventListener("pagehide", remember);
    window.addEventListener("blur", remember);
    return () => {
      cancelAnimationFrame(frame);
      remember();
      window.removeEventListener("pagehide", remember);
      window.removeEventListener("blur", remember);
    };
  }, [editors, projectId]);
  return editors;
}
