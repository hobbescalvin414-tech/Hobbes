import { TextAlign } from "@tiptap/extension-text-align";

export const paragraphAlignment = TextAlign.configure({
  types: ["paragraph", "heading"],
  alignments: ["left", "center"]
});
