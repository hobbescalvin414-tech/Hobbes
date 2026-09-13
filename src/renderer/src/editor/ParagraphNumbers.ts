import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { isNumberedManuscriptParagraph } from "../../../domain/manuscript";

export const paragraphNumberKey = new PluginKey<DecorationSet>("paragraphNumbers");

export function paragraphNumberDecorations(document: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = [];
  let number = 0;
  document.descendants((node, position) => {
    if (!isNumberedManuscriptParagraph(node.type.name, node.textContent)) return;
    decorations.push(Decoration.node(position, position + node.nodeSize, {
      "data-paragraph-number": String(++number)
    }));
    return false;
  });
  return DecorationSet.create(document, decorations);
}

/** Decorations belong to the view, never the manuscript schema or saved JSON. */
export const ParagraphNumbers = Extension.create({
  name: "paragraphNumbers",
  addProseMirrorPlugins() {
    return [new Plugin<DecorationSet>({
      key: paragraphNumberKey,
      state: {
        init: (_config, state) => paragraphNumberDecorations(state.doc),
        apply: (transaction, previous) => transaction.docChanged ? paragraphNumberDecorations(transaction.doc) : previous
      },
      props: { decorations: (state) => paragraphNumberKey.getState(state) }
    })];
  }
});
