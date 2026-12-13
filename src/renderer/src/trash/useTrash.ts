import { useState, type Dispatch, type SetStateAction } from "react";
import type { TrashedAnnotation } from "../../../domain/annotation";
import type { TrashedDocument } from "../../../domain/document";
import type { ProjectData } from "../../../domain/project";
import type { useManuscript } from "../writing/useManuscript";

type TrashTarget = { kind: "document"; id: string; title: string } | { kind: "annotation"; id: string };
type TrashItems = { documents: TrashedDocument[]; annotations: TrashedAnnotation[] };

export function useTrash({ currentProject, manuscript, setData, onError, onRemoved, onRestored }: {
  currentProject(): ProjectData | null;
  manuscript: Pick<ReturnType<typeof useManuscript>, "flush" | "applyStructure">;
  setData: Dispatch<SetStateAction<ProjectData | null>>;
  onError(message: string): void;
  onRemoved(target: TrashTarget, nextId: string | null): void;
  onRestored(documentId: string): void;
}) {
  const [items, setItems] = useState<TrashItems | null>(null);
  const [pending, ask] = useState<TrashTarget | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  function close() {
    setItems(null);
    ask(null);
  }

  function reset() {
    close();
    setBusyId(null);
  }

  async function open() {
    const projectId = currentProject()?.project.id;
    if (!projectId) return;
    try {
      const [documents, annotations] = await Promise.all([
        window.hobbes.listTrashedDocuments({ projectId }),
        window.hobbes.listTrashedTags({ projectId })
      ]);
      if (currentProject()) setItems({ documents, annotations });
    } catch (cause) {
      if (currentProject()) onError(cause instanceof Error ? cause.message : "无法打开废稿箱");
    }
  }

  async function confirm() {
    const projectId = currentProject()?.project.id;
    if (!pending || busyId || !projectId) return;
    const { kind, id } = pending;
    setBusyId(id);
    try {
      if (kind === "document") {
        await manuscript.flush();
        const data = currentProject();
        if (!data || data.project.manuscriptMode !== "chapters" || data.documents.length <= 1) return;
        const index = data.documents.findIndex((item) => item.id === id);
        const result = await window.hobbes.moveDocumentToTrash({
          projectId: data.project.id, documentId: id, expectedStructureRevision: data.project.structureRevision
        });
        if (!currentProject() || !manuscript.applyStructure(result)) return;
        setData((current) => current ? {
          ...current, annotations: current.annotations.filter((item) => item.documentId !== id)
        } : current);
        const next = result.documents[Math.min(Math.max(index, 0), result.documents.length - 1)];
        onRemoved(pending, next?.id ?? null);
      } else {
        await window.hobbes.deleteTag({ projectId, id });
        if (!currentProject()) return;
        setData((current) => current ? {
          ...current, annotations: current.annotations.filter((item) => item.id !== id)
        } : current);
        onRemoved(pending, null);
      }
    } catch (cause) {
      const fallback = kind === "document" ? "无法将章节移到废稿箱" : "无法将批注移到废稿箱";
      if (currentProject()) onError(cause instanceof Error ? cause.message : fallback);
    } finally {
      if (currentProject()) reset();
    }
  }

  async function restore(kind: TrashTarget["kind"], id: string) {
    const projectId = currentProject()?.project.id;
    if (!projectId || busyId) return;
    setBusyId(id);
    try {
      if (kind === "document") {
        await manuscript.flush();
        const data = currentProject();
        if (!data) return;
        await window.hobbes.restoreDocument({
          projectId, documentId: id, expectedStructureRevision: data.project.structureRevision
        });
        if (!currentProject()) return;
        const refreshed = await window.hobbes.openProject({ projectId });
        if (!currentProject() || !manuscript.applyStructure(refreshed)) return;
        const notes = refreshed.annotations.filter((item) => item.documentId === id);
        setData((latest) => latest ? {
          ...latest,
          annotations: [...latest.annotations, ...notes.filter((item) => !latest.annotations.some((existing) => existing.id === item.id))]
        } : latest);
        setItems((list) => list && { ...list, documents: list.documents.filter((item) => item.id !== id) });
        onRestored(id);
      } else {
        const restored = await window.hobbes.restoreTag({ projectId, id });
        if (!currentProject()) return;
        setData((current) => current ? { ...current, annotations: [...current.annotations, restored] } : current);
        setItems((list) => list && { ...list, annotations: list.annotations.filter((item) => item.id !== id) });
      }
    } catch (cause) {
      const fallback = kind === "document" ? "无法恢复章节" : "恢复失败。若章节已移除，请先恢复章节。";
      if (currentProject()) onError(cause instanceof Error ? cause.message : fallback);
    } finally {
      if (currentProject()) setBusyId(null);
    }
  }

  return { items, pending, busyId, open, close, reset, ask, confirm, restore };
}
