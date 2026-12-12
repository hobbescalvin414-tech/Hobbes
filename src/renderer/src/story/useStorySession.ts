import { useEffect, useRef, useState } from "react";
import type { ProjectData } from "../../../domain/project";
import { readerChanged } from "../../../domain/reader";
import type { GraphKind, MaintenanceInput, StoryData, StoryTaskInput } from "../../../shared/story";
import type { SidebarTab } from "../side/RightSidebar";
import { presentStuckError } from "../stuck/presentation";

export type StorySession = ReturnType<typeof useStorySession>;

export function useStorySession(
  project: ProjectData | null,
  tab: SidebarTab | null,
  lastCruise: string | undefined,
  flush: (projectId: string) => Promise<void>,
  refreshMemory: () => void,
  showError: (message: string) => void
) {
  const projectId = project?.project.id;
  const [data, setData] = useState<StoryData | null>(null);
  const [active, setActive] = useState<StoryTaskInput["target"] | null>(null);
  const [guidance, setGuidance] = useState<Partial<Record<MaintenanceInput["target"], string>>>({});
  const [revision, setRevision] = useState(0);
  const graphUpdate = tab === "reader" ? undefined : lastCruise;
  const pending = useRef<string | null>(null);
  const refresh = () => setRevision((value) => value + 1);

  function cancel() {
    const id = pending.current;
    pending.current = null;
    setActive(null);
    if (id) void window.hobbes.cancelStoryTask(id);
  }

  useEffect(() => {
    setData(null);
    setGuidance({});
    return cancel;
  }, [projectId]);

  useEffect(() => {
    if (!projectId || (tab !== "tools" && tab !== "characters" && tab !== "plot" && tab !== "reader")) return;
    let current = true;
    void window.hobbes.getStoryData(projectId, tab).then((result) => {
      if (current) setData(result);
    }).catch(() => { if (current) showError("暂时无法读取图和笔记。"); });
    return () => { current = false; };
  }, [projectId, tab, graphUpdate, revision]);

  async function toggle(kind: GraphKind, enabled: boolean) {
    if (!projectId) return;
    try {
      await window.hobbes.setGraphMaintenance(projectId, kind, enabled);
      refresh();
    } catch {
      showError("无法更新自动维护设置。");
    }
  }

  async function run(input: StoryTaskInput) {
    if (!projectId || pending.current) return;
    const id = crypto.randomUUID();
    pending.current = id;
    setActive(input.target);
    try {
      await flush(projectId);
      if (pending.current !== id) return;
      await window.hobbes.runStoryTask(projectId, id, input);
      if (pending.current === id && input.target !== "reader") {
        setGuidance((drafts) => ({ ...drafts, [input.target]: "" }));
      }
    } catch (cause) {
      if (pending.current === id) {
        const message = cause instanceof Error ? cause.message.split("Error: ").at(-1) : "";
        showError(presentStuckError(cause, message && /\p{Script=Han}/u.test(message) ? message : "这次任务没有完成，请重试。"));
      }
    } finally {
      if (pending.current === id) {
        pending.current = null;
        setActive(null);
      }
      refresh();
      if (input.target !== "reader") refreshMemory();
    }
  }

  const reader = tab === "reader" && data?.section === "reader" ? data.reader : null;
  const changed = reader && project && (reader.changed || reader.structureRevision !== project.project.structureRevision
    || readerChanged(reader.versions, project.documents));
  return { data, changed, active, guidance, setGuidance, toggle, run, cancel };
}
