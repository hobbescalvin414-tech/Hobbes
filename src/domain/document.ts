import type { JsonValue } from "../shared/json";

export type DocumentContent = {
  schemaVersion: 1;
  value: JsonValue;
};

export type Document = {
  id: string;
  projectId: string;
  kind: "chapter";
  title: string;
  order: number;
  content: DocumentContent;
  revision: number;
  updatedAt: string;
};

export const emptyDocumentContent = (): DocumentContent => ({
  schemaVersion: 1,
  value: {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "从这里开始写你的故事。" }]
      }
    ]
  }
});

export function getDocumentText(content: DocumentContent): string {
  const parts: string[] = [];

  const read = (value: JsonValue): void => {
    if (Array.isArray(value)) {
      value.forEach(read);
      return;
    }
    if (!value || typeof value !== "object") {
      return;
    }
    if (typeof value.text === "string") {
      parts.push(value.text);
    }
    if (Array.isArray(value.content)) {
      value.content.forEach(read);
      if (["paragraph", "heading", "blockquote", "listItem"].includes(String(value.type))) {
        parts.push("\n");
      }
    }
  };

  read(content.value);
  return parts.join("").trim();
}
