import { contextBridge, ipcRenderer } from "electron";
import { channels } from "../shared/channels";
import type { HobbesApi } from "../shared/ipc";
import type { StuckActivityMessage } from "../shared/stuck";

const activityStatuses = new Set([
  "preparing", "reading-selection", "reading-chapter", "reading-manuscript",
  "searching-manuscript", "reading-annotations", "reading-memory",
  "organizing-context", "thinking", "preparing-result", "still-working"
]);

function parseStuckActivityMessage(value: unknown): StuckActivityMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Stuck activity message");
  const message = value as Record<string, unknown>;
  if (typeof message.requestId !== "string" || Object.keys(message).some((key) => key !== "requestId" && key !== "activity")) {
    throw new Error("Invalid Stuck activity message");
  }
  if (message.activity === null) return { requestId: message.requestId, activity: null };
  if (!message.activity || typeof message.activity !== "object" || Array.isArray(message.activity)) {
    throw new Error("Invalid Stuck activity message");
  }
  const activity = message.activity as Record<string, unknown>;
  if ((activity.phase !== "question" && activity.phase !== "note") ||
      typeof activity.status !== "string" || !activityStatuses.has(activity.status) ||
      typeof activity.label !== "string" || activity.label.length < 1 || activity.label.length > 80 ||
      Object.keys(activity).some((key) => key !== "phase" && key !== "status" && key !== "label")) {
    throw new Error("Invalid Stuck activity message");
  }
  return { requestId: message.requestId, activity: activity as StuckActivityMessage["activity"] };
}

const api: HobbesApi = {
  listProjects: () => ipcRenderer.invoke(channels.listProjects),
  lastOpenedProject: () => ipcRenderer.invoke(channels.lastOpenedProject),
  openProject: (input) => ipcRenderer.invoke(channels.openProject, input),
  createProject: (input) => ipcRenderer.invoke(channels.createProject, input),
  saveDocument: (input) => ipcRenderer.invoke(channels.saveDocument, input),
  getDocumentRecovery: (input) => ipcRenderer.invoke(channels.getDocumentRecovery, input),
  resolveDocumentRecovery: (input) => ipcRenderer.invoke(channels.resolveDocumentRecovery, input),
  createDocument: (input) => ipcRenderer.invoke(channels.createDocument, input),
  renameDocument: (input) => ipcRenderer.invoke(channels.renameDocument, input),
  listTrashedDocuments: (input) => ipcRenderer.invoke(channels.listTrashedDocuments, input),
  moveDocumentToTrash: (input) => ipcRenderer.invoke(channels.moveDocumentToTrash, input),
  restoreDocument: (input) => ipcRenderer.invoke(channels.restoreDocument, input),
  updateStoryInfo: (input) => ipcRenderer.invoke(channels.updateStoryInfo, input),
  getEditorPreferences: () => ipcRenderer.invoke(channels.getEditorPreferences),
  updateEditorPreferences: (input) => ipcRenderer.invoke(channels.updateEditorPreferences, input),
  onCloseRequested: (callback) => {
    const listener = (): void => callback();
    ipcRenderer.on(channels.closeRequested, listener);
    return () => ipcRenderer.removeListener(channels.closeRequested, listener);
  },
  closeReady: () => ipcRenderer.invoke(channels.closeReady),
  addTag: (input) => ipcRenderer.invoke(channels.addTag, input),
  deleteTag: (input) => ipcRenderer.invoke(channels.deleteTag, input),
  listTrashedTags: (input) => ipcRenderer.invoke(channels.listTrashedTags, input),
  restoreTag: (input) => ipcRenderer.invoke(channels.restoreTag, input),
  startStuck: (input) => ipcRenderer.invoke(channels.startStuck, input),
  replyStuck: (input) => ipcRenderer.invoke(channels.replyStuck, input),
  cancelStuck: (input) => ipcRenderer.invoke(channels.cancelStuck, input),
  saveStuck: (input) => ipcRenderer.invoke(channels.saveStuck, input),
  discardStuck: (input) => ipcRenderer.invoke(channels.discardStuck, input),
  onStuckActivity: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, message: unknown): void => callback(parseStuckActivityMessage(message));
    ipcRenderer.on(channels.stuckActivity, listener);
    return () => ipcRenderer.removeListener(channels.stuckActivity, listener);
  },
  correctMemory: (input) => ipcRenderer.invoke(channels.correctMemory, input),
  forgetMemory: (input) => ipcRenderer.invoke(channels.forgetMemory, input),
  clearMemory: (input) => ipcRenderer.invoke(channels.clearMemory, input),
  undoMemory: (input) => ipcRenderer.invoke(channels.undoMemory, input)
};

contextBridge.exposeInMainWorld("hobbes", api);
