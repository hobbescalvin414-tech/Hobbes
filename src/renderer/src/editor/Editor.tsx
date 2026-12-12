import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { ParagraphNumbers } from "./ParagraphNumbers";
import Placeholder from "@tiptap/extension-placeholder";
import type { EditorView } from "@tiptap/pm/view";
import type { Editors } from "../writing/useWritingPlace";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Annotation } from "../../../domain/annotation";
import type { DocumentContent } from "../../../domain/document";
import { fromEditorContent, toEditorContent } from "./content";

export type Selection = {
  from: number;
  to: number;
  quote: string;
};

export function selectionPayload(selection: Selection): Selection {
  return { from: selection.from, to: selection.to, quote: selection.quote };
}

type Props = {
  editors: Editors;
  documentId: string;
  content: DocumentContent;
  annotations: Annotation[];
  onChange(content: DocumentContent): void;
  onSelection(selection: Selection | null): void;
  onSaveTag(text: string, selection: Selection): Promise<void>;
  onOpenAnnotation(id: string): void;
  onAnnotationPositions(positions: Record<string, number>): void;
};

type Menu = Selection & { x: number; y: number };
type Composer = Selection & { x: number; y: number };

type Bookmark = { key: string; top: number; annotations: Annotation[] };

export function handleManuscriptTab(view: EditorView, event: KeyboardEvent): boolean {
  if (event.key !== "Tab") return false;
  event.preventDefault();
  const { from, to } = view.state.selection;
  if (event.shiftKey) {
    const start = Math.max(1, from - 2);
    const before = view.state.doc.textBetween(start, from, "", "");
    if (before === "　　") view.dispatch(view.state.tr.delete(start, from));
    return true;
  }
  view.dispatch(view.state.tr.insertText("　　", from, to));
  return true;
}

export function Editor({ editors, documentId, content, annotations, onChange, onSelection, onSaveTag, onOpenAnnotation, onAnnotationPositions }: Props): React.JSX.Element {
  const selection = useRef<Selection | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [composer, setComposer] = useState<Composer | null>(null);
  const [tagText, setTagText] = useState("");
  const [tagBusy, setTagBusy] = useState(false);
  const [tagError, setTagError] = useState<string | null>(null);
  const tagInput = useRef<HTMLTextAreaElement>(null);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const positionListener = useRef(onAnnotationPositions);
  positionListener.current = onAnnotationPositions;
  const editor = useEditor({
    extensions: [StarterKit, ParagraphNumbers, Placeholder.configure({ placeholder: "从这里开始写你的故事。" })],
    content: toEditorContent(content),
    editorProps: {
      attributes: {
        class: "manuscript",
        spellcheck: "true"
      },
      scrollThreshold: { top: 85, right: 0, bottom: 72, left: 0 },
      scrollMargin: { top: 110, right: 0, bottom: 155, left: 0 },
      handleKeyDown: handleManuscriptTab
    },
    onUpdate: ({ editor: nextEditor }) => {
      onChange(fromEditorContent(nextEditor.getJSON()));
    },
    onSelectionUpdate: ({ editor: nextEditor }) => {
      if (nextEditor.view.composing) return;
      const { from, to, empty } = nextEditor.state.selection;
      if (empty) {
        selection.current = null;
        onSelection(null);
        return;
      }
      const quote = nextEditor.state.doc.textBetween(from, to, "\n");
      selection.current = quote.trim() ? { from, to, quote } : null;
      onSelection(selection.current);
    }
  });

  useLayoutEffect(() => {
    if (!editor) return;
    editors.set(documentId, editor);
    return () => { editors.delete(documentId); };
  }, [editor, editors, documentId]);

  useEffect(() => {
    if (!editor || !wrap.current) return;
    if (annotations.length === 0) {
      setBookmarks([]);
      positionListener.current({});
      return;
    }
    let frame = 0;
    const update = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!wrap.current) return;
        const rect = wrap.current.getBoundingClientRect();
        const grouped = new Map<string, Bookmark>();
        const sourcePositions: Record<string, number> = {};
        for (const annotation of annotations) {
          const position = Math.min(Math.max(annotation.anchor.to, 1), editor.state.doc.content.size);
          const resolved = editor.state.doc.resolve(position);
          let depth = resolved.depth;
          while (depth > 0 && !resolved.node(depth).isTextblock) depth -= 1;
          const blockStart = depth > 0 ? resolved.start(depth) : position;
          const blockEnd = depth > 0 ? resolved.end(depth) : position;
          const key = `${blockStart}:${blockEnd}`;
          const existing = grouped.get(key);
          if (existing) {
            existing.annotations.push(annotation);
          } else {
            const safeEnd = Math.min(Math.max(blockEnd, 1), editor.state.doc.content.size);
            const coords = editor.view.coordsAtPos(safeEnd, -1);
            sourcePositions[annotation.id] = coords.top + window.scrollY;
            grouped.set(key, {
              key,
              top: Math.max(0, coords.bottom - rect.top - 22),
              annotations: [annotation]
            });
          }
          if (!(annotation.id in sourcePositions)) {
            const safeEnd = Math.min(Math.max(blockEnd, 1), editor.state.doc.content.size);
            sourcePositions[annotation.id] = editor.view.coordsAtPos(safeEnd, -1).top + window.scrollY;
          }
        }
        setBookmarks([...grouped.values()].sort((left, right) => left.top - right.top));
        positionListener.current(sourcePositions);
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(wrap.current);
    editor.on("transaction", update);
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      editor.off("transaction", update);
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [annotations, editor]);

  useEffect(() => {
    if (!menu) return;
    const close = (): void => setMenu(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("scroll", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("scroll", close);
    };
  }, [menu]);

  useEffect(() => {
    if (composer) tagInput.current?.focus();
  }, [composer]);

  const saveTag = async (): Promise<void> => {
    if (!composer || !tagText.trim()) return;
    setTagBusy(true);
    setTagError(null);
    try {
      await onSaveTag(tagText, selectionPayload(composer));
      setComposer(null);
      setTagText("");
    } catch (cause) {
      setTagError(cause instanceof Error ? cause.message : "无法保存");
    } finally {
      setTagBusy(false);
    }
  };

  return (
    <div
      className="editor-wrap"
      ref={wrap}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) editor?.commands.focus("end");
      }}
      onContextMenu={(event) => {
        if (!selection.current) return;
        event.preventDefault();
        const bounds = event.currentTarget.getBoundingClientRect();
        setMenu({ ...selection.current, x: event.clientX - bounds.left, y: event.clientY - bounds.top });
      }}
    >
      <EditorContent editor={editor} />
      {bookmarks.map((bookmark) => (
        <button
          className="annotation-bookmark"
          aria-label={bookmark.annotations.length === 1 ? "打开此段批注" : `打开此段的 ${bookmark.annotations.length} 条批注`}
          key={bookmark.key}
          onClick={() => onOpenAnnotation(bookmark.annotations[0].id)}
          style={{ top: bookmark.top }}
          title="查看批注"
        >
          <span className="bookmark-shape" aria-hidden="true" />
          {bookmark.annotations.length > 1 && <small>{bookmark.annotations.length}</small>}
        </button>
      ))}
      {menu && (
        <div
          className="text-menu"
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            onClick={() => {
              setComposer({ ...menu, x: Math.max(0, menu.x - 24), y: menu.y + 16 });
              setMenu(null);
            }}
          >
            添加标签
          </button>
        </div>
      )}
      {composer && (
        <div className="text-compose" style={{ left: composer.x, top: composer.y }}>
          <p>“{composer.quote}”</p>
          <textarea
            ref={tagInput}
            value={tagText}
            onChange={(event) => setTagText(event.target.value)}
            placeholder="写下批注…"
            rows={3}
          />
          <div className="actions">
            <button
              className="secondary"
              onClick={() => {
                setComposer(null);
                setTagText("");
                setTagError(null);
              }}
            >
              取消
            </button>
            <button disabled={!tagText.trim() || tagBusy} onClick={() => void saveTag()}>
              {tagBusy ? "保存中…" : "保存"}
            </button>
          </div>
          {tagError && <p className="error">{tagError}</p>}
        </div>
      )}
    </div>
  );
}
