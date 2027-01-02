import type { Editors } from "./useWritingPlace";
import { useEffect, useMemo } from "react";
import { WritingSession } from "../editor/writing";
import type { Annotation } from "../../../domain/annotation";
import type { Document, DocumentContent } from "../../../domain/document";
import { Editor, type Selection } from "../editor/Editor";

export function ManuscriptFlow({ editors, documents, annotations, activeId, manuscriptMode, recoveryKey, onActivate, onChange, onTitleChange, onTitleBlur, onSelection, onSaveTag, onOpenAnnotation, onAnnotationPositions }: {
  editors: Editors;
  documents: Document[];
  annotations: Annotation[];
  activeId: string;
  manuscriptMode: "single" | "chapters";
  recoveryKey(document: Document): string;
  onActivate(documentId: string): void;
  onChange(documentId: string, content: DocumentContent): void;
  onTitleChange(documentId: string, title: string): void;
  onTitleBlur(documentId: string, title: string): void;
  onSelection(documentId: string, selection: Selection | null): void;
  onSaveTag(documentId: string, text: string, selection: Selection): Promise<void>;
  onOpenAnnotation(documentId: string, annotationId: string): void;
  onAnnotationPositions(documentId: string, positions: Record<string, number>): void;
}): React.JSX.Element {
  const projectId = documents[0]?.projectId;
  const writing = useMemo(() => new WritingSession(projectId), [projectId]);
  useEffect(() => () => { void writing.finish(); }, [writing]);
  return <div className="manuscript-flow">
    {documents.map((document) => {
      const documentAnnotations = annotations.filter((item) => item.documentId === document.id);
      return <section className={document.id === activeId ? "chapter-section active" : "chapter-section"} id={`document-${document.id}`} key={document.id}>
        {manuscriptMode === "chapters" && <input
          className="chapter-title"
          aria-label="章节标题"
          value={document.title}
          placeholder="未命名章节"
          onFocus={() => onActivate(document.id)}
          onChange={(event) => onTitleChange(document.id, event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            editors.get(document.id)?.commands.focus("start");
          }}
          onBlur={(event) => onTitleBlur(document.id, event.target.value)}
        />}
        <Editor
          writing={writing}
          editors={editors}
          documentId={document.id}
          key={recoveryKey(document)}
          content={document.content}
          annotations={documentAnnotations}
          onChange={(content) => onChange(document.id, content)}
          onSelection={(selection) => onSelection(document.id, selection)}
          onSaveTag={(text, selection) => onSaveTag(document.id, text, selection)}
          onOpenAnnotation={(id) => onOpenAnnotation(document.id, id)}
          onAnnotationPositions={(positions) => onAnnotationPositions(document.id, positions)}
        />
      </section>;
    })}
  </div>;
}
