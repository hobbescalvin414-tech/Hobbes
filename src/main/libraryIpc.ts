import { dialog, type BrowserWindow } from "electron";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { prepareBook, type Library } from "../app/library";
import { channels } from "../shared/channels";
import { libraryAction, type Book } from "../shared/library";
import { windowIpc } from "./windowIpc";

const request = z.strictObject({ projectId: z.string().min(1).max(500), input: libraryAction });

export function registerLibraryIpc(window: BrowserWindow, library: Library, currentProject: () => string | null, changed?: (id: string) => void) {
  let active: AbortController | undefined;
  let pending: undefined | { projectId: string; draft: Awaited<ReturnType<typeof prepareBook>>; replace?: Pick<Book, "id" | "version"> };
  const cancel = () => {
    active?.abort();
    active = undefined;
    pending = undefined;
  };
  windowIpc(window)(channels.library, async value => {
    const { projectId, input } = request.parse(value);
    if (projectId !== currentProject()) throw new Error("请重新打开项目。");
    switch (input.action) {
      case "cancel": return cancel();
      case "list": return library.list(projectId);
      case "chatSemantic": return library.setChatSemantic(projectId,input.enabled,input.provider);
      case "semantic": return library.setSemantic(projectId,input.enabled,input.provider);
      case "read": return library.read(projectId, input);
      case "remove": {
        const removed = library.remove(projectId, input);
        changed?.(projectId);
        return removed;
      }
      case "confirm": {
        if (!pending || pending.projectId !== projectId || input.token !== pending.draft.preview.token) throw new Error("请重新选择文件。");
        const saved = library.confirm(projectId, pending.draft, input.fields, pending.replace);
        pending = undefined;
        changed?.(projectId);
        return saved;
      }
    }
    cancel();
    const controller = active = new AbortController();
    const signal = controller.signal;
    const progress = (percent: number) => {
      if (!signal.aborted && !window.webContents.isDestroyed()) window.webContents.send(channels.libraryProgress, projectId, percent);
    };
    try {
      if (input.action === "search") return await library.search(projectId, input, signal, input.semantic);
      if (input.action === "index") return await library.index(projectId, input, signal, progress);
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: "选择文学资料", properties: ["openFile"],
        filters: [{ name: "文学资料", extensions: ["txt", "md", "markdown", "docx"] }]
      });
      if (canceled || signal.aborted) return null;
      const name = filePaths[0];
      const bytes = await readFile(name, { signal }).catch(() => { throw new Error("无法读取文件。"); });
      const draft = await prepareBook(name, bytes, signal, progress);
      signal.throwIfAborted();
      if (projectId !== currentProject()) throw new Error("项目已切换。");
      pending = { projectId, draft, replace: input.replace };
      return draft.preview;
    } finally {
      if (active === controller) active = undefined;
    }
  });
  return cancel;
}
