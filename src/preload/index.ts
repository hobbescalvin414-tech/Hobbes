import { contextBridge, ipcRenderer } from "electron";
import { channels } from "../shared/channels";
import type { HobbesApi } from "../shared/ipc";

const api: HobbesApi = {
  openProject: () => ipcRenderer.invoke(channels.openProject),
  saveDocument: (input) => ipcRenderer.invoke(channels.saveDocument, input),
  onCloseRequested: (callback) => {
    const listener = (): void => callback();
    ipcRenderer.on(channels.closeRequested, listener);
    return () => ipcRenderer.removeListener(channels.closeRequested, listener);
  },
  closeReady: () => ipcRenderer.invoke(channels.closeReady),
  addTag: (input) => ipcRenderer.invoke(channels.addTag, input),
  deleteTag: (input) => ipcRenderer.invoke(channels.deleteTag, input),
  startStuck: (input) => ipcRenderer.invoke(channels.startStuck, input),
  replyStuck: (input) => ipcRenderer.invoke(channels.replyStuck, input),
  cancelStuck: (input) => ipcRenderer.invoke(channels.cancelStuck, input),
  saveStuck: (input) => ipcRenderer.invoke(channels.saveStuck, input),
  discardStuck: (input) => ipcRenderer.invoke(channels.discardStuck, input),
  correctMemory: (input) => ipcRenderer.invoke(channels.correctMemory, input),
  forgetMemory: (input) => ipcRenderer.invoke(channels.forgetMemory, input),
  clearMemory: (input) => ipcRenderer.invoke(channels.clearMemory, input),
  undoMemory: (input) => ipcRenderer.invoke(channels.undoMemory, input)
};

contextBridge.exposeInMainWorld("hobbes", api);
