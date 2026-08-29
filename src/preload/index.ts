import { contextBridge, ipcRenderer } from "electron";
import { channels } from "../shared/channels";
import type { HobbesApi } from "../shared/ipc";

const api: HobbesApi = {
  openProject: () => ipcRenderer.invoke(channels.openProject),
  saveDocument: (input) => ipcRenderer.invoke(channels.saveDocument, input),
  addTag: (input) => ipcRenderer.invoke(channels.addTag, input),
  deleteTag: (input) => ipcRenderer.invoke(channels.deleteTag, input),
  startStuck: (input) => ipcRenderer.invoke(channels.startStuck, input),
  replyStuck: (input) => ipcRenderer.invoke(channels.replyStuck, input),
  saveStuck: (input) => ipcRenderer.invoke(channels.saveStuck, input),
  discardStuck: (input) => ipcRenderer.invoke(channels.discardStuck, input)
};

contextBridge.exposeInMainWorld("hobbes", api);
