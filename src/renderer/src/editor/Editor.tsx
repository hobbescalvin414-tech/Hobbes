import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useEffect, useRef, useState } from "react";
import type { Annotation } from "../../../domain/annotation";
import type { DocumentContent } from "../../../domain/document";
import { fromEditorContent, toEditorContent } from "./content";

export type Selection = {
  from: number;
  to: number;
  quote: string;
};

export type AnchorLayout = {
  pageTop: number;
  height: number;
  tops: Record<string, number>;
  selectionTop: number | null;
};

type Props = {
  content: DocumentContent;
  annotations: Annotation[];
  onChange(content: DocumentContent): void;
  onSelection(selection: Selection | null): void;
  onAddTag(selection: Selection): void;
  onLayout(layout: AnchorLayout): void;
};

type Menu = Selection & { x: number; y: number };

export function Editor({ content, annotations, onChange, onSelection, onAddTag, onLayout }: Props): React.JSX.Element {
  const selection = useRef<Selection | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [layoutTick, setLayoutTick] = useState(0);
  const editor = useEditor({
    extensions: [StarterKit],
    content: toEditorContent(content),
    editorProps: {
      attributes: {
        class: "manuscript",
        spellcheck: "true"
      }
    },
    onUpdate: ({ editor: nextEditor }) => {
      onChange(fromEditorContent(nextEditor.getJSON()));
    },
    onSelectionUpdate: ({ editor: nextEditor }) => {
      const { from, to, empty } = nextEditor.state.selection;
      if (empty) {
        selection.current = null;
        onSelection(null);
        setLayoutTick((value) => value + 1);
        return;
      }
      const quote = nextEditor.state.doc.textBetween(from, to, " ").trim();
      selection.current = quote ? { from, to, quote } : null;
      onSelection(selection.current);
      setLayoutTick((value) => value + 1);
    }
  });

  useEffect(() => {
    if (!editor) return;
    let frame = 0;
    const update = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = editor.view.dom.getBoundingClientRect();
        const pageTop = rect.top + window.scrollY;
        const tops: Record<string, number> = {};
        for (const annotation of annotations) {
          if (annotation.anchor.from === 0) {
            tops[annotation.id] = 0;
            continue;
          }
          const position = Math.min(Math.max(annotation.anchor.from, 1), editor.state.doc.content.size);
          tops[annotation.id] = editor.view.coordsAtPos(position).top + window.scrollY - pageTop;
        }
        const currentSelection = selection.current;
        const selectionTop = currentSelection
          ? editor.view.coordsAtPos(Math.min(currentSelection.from, editor.state.doc.content.size)).top + window.scrollY - pageTop
          : null;
        onLayout({ pageTop, height: rect.height, tops, selectionTop });
      });
    };
    update();
    editor.on("transaction", update);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(frame);
      editor.off("transaction", update);
      window.removeEventListener("resize", update);
    };
  }, [annotations, editor, layoutTick, onLayout]);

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

  return (
    <div
      className="editor-wrap"
      onContextMenu={(event) => {
        if (!selection.current) return;
        event.preventDefault();
        setMenu({ ...selection.current, x: event.clientX, y: event.clientY });
      }}
    >
      <EditorContent editor={editor} />
      {menu && (
        <div
          className="text-menu"
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            onClick={() => {
              onAddTag(menu);
              setMenu(null);
            }}
          >
            添加标签
          </button>
        </div>
      )}
    </div>
  );
}
