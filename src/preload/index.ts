import type { ChatProgress } from "../shared/chat";
import "./zoom";
import { contextBridge, ipcRenderer } from "electron";
import { channels } from "../shared/channels";
import type { ReviewActivityMessage } from "../shared/review";
import type { HobbesApi } from "../shared/ipc";
import type { StuckActivityMessage } from "../shared/stuck";
import type { CruiseStatusView } from "../domain/cruise";
import type { DeveloperLogEvent } from "../domain/developerLog";

const developerLogSources = new Set(["runtime", "scheduler", "reasoning", "activity", "retrieval"]);
const developerLogLevels = new Set(["info", "warning", "error"]);
const developerLogKeys = new Set([
  "id", "occurredAt", "source", "kind", "summary", "projectId", "invocationId", "requestId", "level", "detail"
]);

function isJsonValue(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (ancestors.has(value)) return false;

  ancestors.add(value);
  const valid = Array.isArray(value)
    ? value.every((item) => isJsonValue(item, ancestors))
    : (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
      Object.values(value).every((item) => isJsonValue(item, ancestors));
  ancestors.delete(value);
  return valid;
}

export function parseDeveloperLogEvent(value: unknown): DeveloperLogEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid developer log event");
  const event = value as Record<string, unknown>;
  const validId = (candidate: unknown): candidate is string =>
    typeof candidate === "string" && candidate.length >= 1 && candidate.length <= 500;
  const validOptionalId = (key: string): boolean => event[key] === undefined || validId(event[key]);

  if (!validId(event.id) || typeof event.occurredAt !== "string" || event.occurredAt.length < 1 ||
      typeof event.source !== "string" || !developerLogSources.has(event.source) ||
      typeof event.kind !== "string" || event.kind.length < 1 ||
      typeof event.summary !== "string" || event.summary.length < 1 ||
      !validOptionalId("projectId") || !validOptionalId("invocationId") || !validOptionalId("requestId") ||
      typeof event.level !== "string" || !developerLogLevels.has(event.level) ||
      (event.detail !== undefined && !isJsonValue(event.detail)) ||
      Object.keys(event).some((key) => !developerLogKeys.has(key))) {
    throw new Error("Invalid developer log event");
  }
  return event as DeveloperLogEvent;
}

const activityStatuses = new Set([
  "preparing", "reading-selection", "reading-chapter", "reading-manuscript",
  "searching-manuscript", "reading-annotations", "reading-memory", "maintaining-memory",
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

const cruiseStatuses = new Set([
  "disabled", "idle", "waiting", "running", "preempting", "succeeded",
  "no-change", "cancelled", "failed", "deferred"
]);
const cruiseActivities = new Set([
  "sleeping", "reading", "remembering", "maintaining-memory", "thinking", "preempting", "resuming"
]);

function parseCruiseStatus(value: unknown): CruiseStatusView {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid cruise status");
  const status = value as Record<string, unknown>;
  const optionalDates = ["lastStartedAt", "lastCompletedAt", "nextEligibleAt"];
  if (typeof status.projectId !== "string" || (status.mode !== "off" && status.mode !== "quiet") ||
      typeof status.lastStatus !== "string" || !cruiseStatuses.has(status.lastStatus) ||
      typeof status.sessionRunCount !== "number" || !Number.isInteger(status.sessionRunCount) || status.sessionRunCount < 0 ||
      typeof status.activity !== "string" || !cruiseActivities.has(status.activity) ||
      typeof status.label !== "string" || status.label.length < 1 || status.label.length > 80 ||
      optionalDates.some((key) => status[key] !== undefined && typeof status[key] !== "string") ||
      Object.keys(status).some((key) => ![
        "projectId", "mode", "lastStatus", "lastStartedAt", "lastCompletedAt", "nextEligibleAt",
        "sessionRunCount", "activity", "label"
      ].includes(key))) {
    throw new Error("Invalid cruise status");
  }
  return status as CruiseStatusView;
}

const api: HobbesApi = {
  chat:(projectId,input)=>ipcRenderer.invoke(channels.chat,{projectId,input}),
  onChat(listener){
    const receive=(_:unknown,event:ChatProgress)=>listener(event);
    ipcRenderer.on(channels.chatProgress,receive);
    return ()=>{ipcRenderer.removeListener(channels.chatProgress,receive);};
  },
  getStoryData: (projectId, section) => ipcRenderer.invoke(channels.getStoryData, { projectId, section }),
  setGraphMaintenance: (projectId, kind, enabled) => ipcRenderer.invoke(channels.setGraphMaintenance, { projectId, kind, enabled }),
  runStoryTask: (projectId, requestId, input) => ipcRenderer.invoke(channels.runStoryTask, { projectId, requestId, input }),
  cancelStoryTask: (requestId) => ipcRenderer.invoke(channels.cancelStoryTask, { requestId }),
  getModelSettings: () => ipcRenderer.invoke(channels.getModelSettings),
  saveModelSettings: (input) => ipcRenderer.invoke(channels.saveModelSettings, input),
  deleteModelKey: (input) => ipcRenderer.invoke(channels.deleteModelKey, input),
  listModels: (input) => ipcRenderer.invoke(channels.listModels, input),
  testModelSettings: (input) => ipcRenderer.invoke(channels.testModelSettings, input),
  cancelModelTest: (input) => ipcRenderer.invoke(channels.cancelModelTest, input),
  exportManuscript: (input) => ipcRenderer.invoke(channels.exportManuscript, input),
  revealExport: () => ipcRenderer.invoke(channels.revealExport),
  library: (projectId, input) => ipcRenderer.invoke(channels.library, { projectId, input }),
  onLibraryProgress: (callback) => {
    const listener = (_event: unknown, projectId: unknown, percent: unknown) => {
      if (typeof projectId === "string" && typeof percent === "number" && percent >= 0 && percent <= 100) callback(projectId, percent);
    };
    ipcRenderer.on(channels.libraryProgress, listener);
    return () => ipcRenderer.removeListener(channels.libraryProgress, listener);
  },
  startCharacter: (input) => ipcRenderer.invoke(channels.startCharacter, input),
  cancelCharacter: (input) => ipcRenderer.invoke(channels.cancelCharacter, input),
  characterHistory: (input) => ipcRenderer.invoke(channels.characterHistory, input),
  saveCharacter: (input) => ipcRenderer.invoke(channels.saveCharacter, input),
  listReviewReports: (input) => ipcRenderer.invoke(channels.listReviewReports, input),
  saveReviewReport: (input) => ipcRenderer.invoke(channels.saveReviewReport, input),
  deleteReviewReport: (input) => ipcRenderer.invoke(channels.deleteReviewReport, input),
  startReview: (input) => ipcRenderer.invoke(channels.startReview, input),
  cancelReview: (input) => ipcRenderer.invoke(channels.cancelReview, input),
  onReviewActivity: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown): void => {
      if (!value || typeof value !== "object") return;
      const message = value as ReviewActivityMessage;
      if (typeof message.requestId !== "string" || (message.label !== null && (typeof message.label !== "string" || message.label.length > 80))
        || (message.pose !== undefined && message.pose !== null && !["writing", "reading", "thinking", "sleeping"].includes(message.pose))
        || Object.keys(message).some((key) => key !== "requestId" && key !== "label" && key !== "pose")) return;
      callback({ requestId: message.requestId, label: message.label, pose: message.pose ?? null });
    };
    ipcRenderer.on(channels.reviewActivity, listener);
    return () => ipcRenderer.removeListener(channels.reviewActivity, listener);
  },
  listProjects: () => ipcRenderer.invoke(channels.listProjects),
  renameProject: (input) => ipcRenderer.invoke(channels.renameProject, input),
  listTrashedProjects: () => ipcRenderer.invoke(channels.listTrashedProjects),
  trashProject: (input) => ipcRenderer.invoke(channels.trashProject, input),
  restoreProject: (input) => ipcRenderer.invoke(channels.restoreProject, input),
  deleteProject: (input) => ipcRenderer.invoke(channels.deleteProject, input),
  writingActivity: () => ipcRenderer.invoke(channels.writingActivity),
  lastOpenedProject: () => ipcRenderer.invoke(channels.lastOpenedProject),
  openProject: (input) => ipcRenderer.invoke(channels.openProject, input),
  previewImport: () => ipcRenderer.invoke(channels.previewImport),
  cancelImport: () => ipcRenderer.invoke(channels.cancelImport),
  createProject: (input) => ipcRenderer.invoke(channels.createProject, input),
  saveDocument: (input) => ipcRenderer.invoke(channels.saveDocument, input),
  recordWriting: (input) => ipcRenderer.invoke(channels.recordWriting, input),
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
  closeReady: (input) => ipcRenderer.invoke(channels.closeReady, input),
  toggleFullScreen: () => ipcRenderer.invoke(channels.toggleFullScreen),
  selectionMenu: () => ipcRenderer.invoke(channels.selectionMenu),
  addTag: (input) => ipcRenderer.invoke(channels.addTag, input),
  updateTag: (input) => ipcRenderer.invoke(channels.updateTag, input),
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
  getMemory: (input) => ipcRenderer.invoke(channels.getMemory, input),
  authorProfile: input => ipcRenderer.invoke(channels.authorProfile,input),
  clearMemory: (input) => ipcRenderer.invoke(channels.clearMemory, input),
  getCruiseSettings: (input) => ipcRenderer.invoke(channels.getCruiseSettings, input),
  updateCruiseSettings: (input) => ipcRenderer.invoke(channels.updateCruiseSettings, input),
  getCruiseStatus: (input) => ipcRenderer.invoke(channels.getCruiseStatus, input),
  cancelCruise: (input) => ipcRenderer.invoke(channels.cancelCruise, input),
  onCruiseStatus: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown): void => callback(parseCruiseStatus(value));
    ipcRenderer.on(channels.cruiseStatus, listener);
    return () => ipcRenderer.removeListener(channels.cruiseStatus, listener);
  },
  exportDeveloperLog: (input) => ipcRenderer.invoke(channels.exportDeveloperLog, input),
  getDeveloperLog: (input) => ipcRenderer.invoke(channels.getDeveloperLog, input),
  onDeveloperLog: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown): void => callback(parseDeveloperLogEvent(value));
    ipcRenderer.on(channels.developerLogEvent, listener);
    return () => ipcRenderer.removeListener(channels.developerLogEvent, listener);
  }
};

contextBridge.exposeInMainWorld("hobbes", api);
