import type { JSONContent } from "@tiptap/core";
import type { DocumentContent } from "../../../domain/document";
import type { JsonValue } from "../../../shared/json";

export function toEditorContent(content: DocumentContent): JSONContent {
  return content.value as JSONContent;
}

export function fromEditorContent(content: JSONContent): DocumentContent {
  return {
    schemaVersion: 1,
    value: JSON.parse(JSON.stringify(content)) as JsonValue
  };
}
