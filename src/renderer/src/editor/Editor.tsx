import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import type { DocumentContent } from "../../../domain/document";
import { fromEditorContent, toEditorContent } from "./content";

export type Selection = {
  from: number;
  to: number;
  quote: string;
};

type Props = {
  content: DocumentContent;
  onChange(content: DocumentContent): void;
  onSelection(selection: Selection | null): void;
};

export function Editor({ content, onChange, onSelection }: Props): React.JSX.Element {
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
        onSelection(null);
        return;
      }
      const quote = nextEditor.state.doc.textBetween(from, to, " ").trim();
      onSelection(quote ? { from, to, quote } : null);
    }
  });

  return <EditorContent editor={editor} />;
}
