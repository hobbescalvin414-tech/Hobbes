import type { Document } from "./document";

export type ReaderVersion = Pick<Document, "id" | "title" | "revision">;
export type ReaderChapter = ReaderVersion & { text: string };

export type ReaderState = {
  notes: string;
  readAt: string;
  progress: string;
  manuscript: ReaderChapter[] | string;
};

export function readerChanged(versions: readonly ReaderVersion[], documents: readonly ReaderVersion[]): boolean {
  return versions.length !== documents.length || versions.some(({ id, title, revision }, index) => {
    const current = documents[index];
    return id !== current.id || title !== current.title || revision !== current.revision;
  });
}
