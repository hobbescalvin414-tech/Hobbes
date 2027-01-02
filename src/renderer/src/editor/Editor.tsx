import { NoteDialog } from "./NoteDialog";
import { WritingCapture, type WritingSession } from "./writing";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { paragraphAlignment } from "../../../shared/formatting";
import { ParagraphNumbers } from "./ParagraphNumbers";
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
  writing: WritingSession;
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

export function Editor({ writing, editors, documentId, content, annotations, onChange, onSelection, onSaveTag, onOpenAnnotation, onAnnotationPositions }: Props): React.JSX.Element {
  const [capture] = useState(() => new WritingCapture(writing, documentId));
  useLayoutEffect(() => writing.register(capture.commit), [writing, capture]);
  const selection = useRef<Selection | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [composer, setComposer] = useState<Selection | null>(null);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const positionListener = useRef(onAnnotationPositions);
  positionListener.current = onAnnotationPositions;
  const editor: ReturnType<typeof useEditor> = useEditor({
    extensions: [StarterKit, paragraphAlignment, ParagraphNumbers],
    content: toEditorContent(content),
    editorProps: {
      attributes: {
        class: "manuscript",
        spellcheck: "true"
      },
      scrollThreshold: { top: 85, right: 0, bottom: 72, left: 0 },
      scrollMargin: { top: 110, right: 0, bottom: 155, left: 0 },
      handleDOMEvents: {
        compositionstart() { capture.start(); return false; },
        compositionend() { capture.end(); return false; }
      },
      handleKeyDown(view, event) {
        capture.key(event.key);
        if (event.ctrlKey && event.code === "KeyE" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          return editor?.commands.toggleTextAlign("center") ?? false;
        }
        return handleManuscriptTab(view, event);
      }
    },
    onTransaction: ({ transaction, editor: nextEditor }) => {
      capture.update(transaction, nextEditor.state.doc, nextEditor.view.composing);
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

  return (
    <div
      className="editor-wrap"
      ref={wrap}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) editor?.commands.focus("end");
      }}
      onKeyDown={(event) => {
        if (event.ctrlKey && event.altKey && event.code === "KeyM" && !event.nativeEvent.isComposing && selection.current) {
          event.preventDefault();
          setComposer(selection.current);
        }
      }}
      onContextMenu={(event) => {
        if (!selection.current || !(event.target as Element).closest(".manuscript")) return;
        event.preventDefault();
        const selected = selection.current;
        void window.hobbes.selectionMenu().then((action) => {
          if (action === "note") setComposer(selected);
          if (action === "strike") editor?.chain().focus().toggleStrike().run();
          if (action === "center") editor?.chain().focus().toggleTextAlign("center").run();
        });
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
      {composer && <NoteDialog quote={composer.quote} onClose={() => setComposer(null)}
        onSave={(text) => onSaveTag(text, selectionPayload(composer))} />}
    </div>
  );
}
