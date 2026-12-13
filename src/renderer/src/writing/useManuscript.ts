import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { getDocumentText, type Document, type DocumentContent } from "../../../domain/document";
import type { ProjectData, ProjectStructureResult } from "../../../domain/project";
import { countManuscriptWords } from "../../../domain/wordCount";
import { DocumentSaveQueue, type SaveStatus } from "../saveQueue";

export function useManuscript(
  dataRef: RefObject<ProjectData | null>,
  setData: Dispatch<SetStateAction<ProjectData | null>>
) {
  const [titleSave, setTitleSave] = useState<SaveStatus>({ state: "saved" });
  const [saveStates, setSaveStates] = useState<Record<string, SaveStatus>>({});
  const [wordCounts, setWordCounts] = useState<Record<string, number>>({});
  const [recoveries, setRecoveries] = useState<Document[]>([]);
  const recovery = recoveries[0];
  const [resolving, setResolving] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const saves = useRef<DocumentSaveQueue | null>(null);
  const pendingTitles = useRef(new Map<string, { projectId: string; documentId: string; title: string }>());
  const titleFlush = useRef<Promise<void> | null>(null);

  useEffect(() => () => saves.current?.dispose(), []);

  const makeQueue = (): DocumentSaveQueue => new DocumentSaveQueue(
    (input) => window.hobbes.saveDocument(input),
    (saved, latestContent) => setData((current) => current ? {
      ...current,
      documents: current.documents.map((item) => item.id === saved.id ? {
        ...item,
        content: latestContent,
        revision: saved.revision,
        updatedAt: saved.updatedAt
      } : item)
    } : current),
    (id, status) => setSaveStates((current) => ({ ...current, [id]: status })),
    500,
    (_value, document) => setRecoveries((items) => [...items, document])
  );

  function open(project: ProjectData, pending: Document[]) {
    saves.current?.dispose();
    const queue = makeQueue();
    project.documents.forEach((document) => queue.track(document));
    saves.current = queue;
    dataRef.current = project;
    pendingTitles.current.clear();
    setRecoveries(pending);
    setResolving(false);
    setRecoveryError(null);
    setSaveStates({});
    setTitleSave({ state: "saved" });
    setWordCounts(Object.fromEntries(project.documents.map((document) => [
      document.id,
      countManuscriptWords(getDocumentText(document.content))
    ])));
    setData(project);
  }

  function close() {
    saves.current?.dispose();
    saves.current = null;
    dataRef.current = null;
    setRecoveries([]);
    setData(null);
  }

  function change(documentId: string, content: DocumentContent) {
    setWordCounts((current) => ({ ...current, [documentId]: countManuscriptWords(getDocumentText(content)) }));
    setData((current) => current ? { ...current, documents: current.documents.map((item) => item.id === documentId ? { ...item, content } : item) } : current);
    saves.current?.change(documentId, content);
  }

  function rename(projectId: string, documentId: string, title: string) {
    pendingTitles.current.set(documentId, { projectId, documentId, title });
    setTitleSave({ state: "saving" });
    setData((current) => current ? {
      ...current,
      documents: current.documents.map((item) => item.id === documentId ? { ...item, title } : item)
    } : current);
  }

  function applyStructure(result: ProjectStructureResult, renamedId?: string): boolean {
    const latest = dataRef.current;
    if (!latest || latest.project.id !== result.project.id || result.project.structureRevision < latest.project.structureRevision) return false;
    const known = new Set(latest.documents.map((item) => item.id));
    for (const document of result.documents) {
      if (!known.has(document.id)) saves.current?.track(document);
    }
    // A queued rename needs the acknowledged revision before React renders.
    dataRef.current = { ...latest, project: result.project };
    setData((current) => current ? mergeStructure(current, result, renamedId) : current);
    setWordCounts((counts) => Object.fromEntries(result.documents.map((item) => [
      item.id, counts[item.id] ?? countManuscriptWords(getDocumentText(item.content))
    ])));
    return true;
  }

  async function resolveRecovery(action: "use-recovery" | "discard-recovery"): Promise<void> {
    if (!recovery || resolving) return;
    const queue = saves.current;
    const { projectId, id, revision } = recovery;
    setResolving(true);
    setRecoveryError(null);
    try {
      const document = await window.hobbes.resolveDocumentRecovery({ projectId, documentId: id, action, expectedRevision: revision });
      if (saves.current !== queue) return;
      saves.current?.track(document);
      setData((current) => current ? {
        ...current,
        documents: current.documents.map((item) => item.id === id
          ? { ...item, content: document.content, revision: document.revision, updatedAt: document.updatedAt }
          : item)
      } : current);
      setWordCounts((current) => ({ ...current, [id]: countManuscriptWords(getDocumentText(document.content)) }));
      setSaveStates((current) => ({ ...current, [id]: { state: "saved" } }));
      setRecoveries((items) => items.slice(1));
    } catch (cause) {
      if (saves.current === queue) setRecoveryError(cause instanceof Error ? cause.message : "恢复失败，请重试。");
    } finally {
      if (saves.current === queue) setResolving(false);
    }
  }

  async function flushDocument(id: string) {
    if (!saves.current) throw new Error("Save queue unavailable");
    await saves.current.flush(id);
  }

  async function flush(): Promise<void> {
    await Promise.all([saves.current?.flushAll(), flushTitles()]);
  }

  async function flushTitles(): Promise<void> {
    if (titleFlush.current) return titleFlush.current;
    if (!pendingTitles.current.size) return;
    const run = async (): Promise<void> => {
      while (pendingTitles.current.size > 0) {
        const draft = pendingTitles.current.values().next().value;
        if (!draft) break;
        pendingTitles.current.delete(draft.documentId);
        const current = dataRef.current;
        if (!current || current.project.id !== draft.projectId) continue;
        try {
          const result = await window.hobbes.renameDocument({
            projectId: draft.projectId,
            documentId: draft.documentId,
            title: draft.title,
            expectedStructureRevision: current.project.structureRevision
          });
          applyStructure(result, pendingTitles.current.has(draft.documentId) ? undefined : draft.documentId);
        } catch (cause) {
          if (dataRef.current?.project.id === draft.projectId && !pendingTitles.current.has(draft.documentId)) {
            pendingTitles.current.set(draft.documentId, draft);
          }
          throw cause;
        }
      }
    };
    const running = run().then(() => setTitleSave({ state: "saved" }), (cause) => {
      setTitleSave({ state: "error", error: cause instanceof Error ? cause.message : "章名保存失败" });
      throw cause;
    }).finally(() => {
      if (titleFlush.current === running) titleFlush.current = null;
    });
    titleFlush.current = running;
    return running;
  }

  const statuses = [titleSave, ...Object.values(saveStates)];
  const saveStatus = statuses.find(({ state }) => state === "error")
    ?? statuses.find(({ state }) => state === "saving") ?? titleSave;
  const saveLabel = saveStatus.state === "saving" ? "保存中" : saveStatus.state === "error"
    ? saveStatus.error?.includes("revision conflict") ? "保存冲突" : "保存失败" : "已保存";

  return {
    open, close, change, rename, applyStructure, wordCounts, flushDocument, flushTitles, flush, saveStatus, saveLabel,
    recovery, resolveRecovery, resolving, recoveryError, setRecoveryError
  };
}

/** Structure responses do not own the renderer's current manuscript or title drafts. */
function mergeStructure(current: ProjectData, result: ProjectStructureResult, renamedId?: string): ProjectData {
  if (current.project.id !== result.project.id || result.project.structureRevision < current.project.structureRevision) return current;
  const byId = new Map(current.documents.map((item) => [item.id, item]));
  return {
    ...current,
    project: result.project,
    documents: result.documents.map((document) => {
      const local = byId.get(document.id);
      return local ? { ...local, order: document.order, title: document.id === renamedId ? document.title : local.title } : document;
    })
  };
}
