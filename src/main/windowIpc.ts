import { randomUUID } from "node:crypto";
import type { DeveloperLog } from "./developerLog";
import { logActivity } from "./logActivity";
import { ipcMain, type BrowserWindow } from "electron";
import type { channels } from "../shared/channels";

type Channel = (typeof channels)[keyof typeof channels];

const observers = new WeakMap<BrowserWindow,{log:DeveloperLog; project:()=>string|null}>();

export function observeWindow(window: BrowserWindow, log: DeveloperLog, project:()=>string|null) {
  observers.set(window,{log,project});
}

export function windowIpc(window: BrowserWindow) {
  return (channel: Channel, handle: (value: unknown) => unknown): void => {
    ipcMain.handle(channel, (event, value: unknown) => {
      if (event.sender.id !== window.webContents.id || event.senderFrame !== event.sender.mainFrame) {
        throw new Error("IPC sender is not allowed");
      }
      const observer = observers.get(window);
      if (!observer || /^(developer-log|model-settings|window|preferences):|^project-trash:delete$|:get-status$/.test(channel)) return handle(value);
      const { log } = observer;
      const start = Date.now();
      let project: string | null = null;
      try { project = observer.project(); } catch { /* store may be closing */ }
      return log.operation.run(randomUUID(), () => {
        const finish = (result:unknown, failed=false) => {
          try { logActivity(log, project, channel, value, result, failed, Date.now()-start); }
          catch { /* do not affect the outcome of an editor operation */ }
          return result;
        };
        try {
          const result = handle(value);
          return result instanceof Promise
            ? result.then(data=>finish(data),error=>{ finish(error,true); throw error; })
            : finish(result);
        } catch (error) { finish(error,true); throw error; }
      });
    });
  };
}
