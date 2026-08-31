export type TextAnchor = {
  documentId: string;
  revision: number;
  from: number;
  to: number;
  quote: string;
};

export type AnnotationKind = "author-intent" | "author-note";

// AI observations remain transient candidates until the author chooses a
// durable, author-owned artifact. They are deliberately not AnnotationKind.
export type AnnotationCandidate = {
  source: "ai";
  text: string;
  anchor: TextAnchor;
};

export type Annotation = {
  id: string;
  projectId: string;
  documentId: string;
  kind: AnnotationKind;
  text: string;
  anchor: TextAnchor;
  createdAt: string;
};

export type AuthorIntent = Annotation & {
  kind: "author-intent";
};

export type AuthorTag = Annotation & {
  kind: "author-note";
};

export type IntentDraft = {
  text: string;
  anchor: TextAnchor;
};

export type TagDraft = {
  text: string;
  anchor: TextAnchor;
};

export type TrashedAnnotation = Annotation & {
  deletedAt: string;
};
