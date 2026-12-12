import { ipcMain, Menu, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { chooseManuscript } from "./importManuscript";
import type { DocumentService } from "../app/documentService";
import type { ProjectService } from "../app/projectService";
import { StuckActivityProjector } from "../app/stuckActivity";
import type { TagService } from "../app/tagService";
import type { ProjectMemoryService } from "../app/projectMemory";
import type { PreferenceService } from "../app/preferenceService";
import type { StoryInfoService } from "../app/storyInfoService";
import type { CruiseController } from "../app/cruise";
import type { CruiseDisclosure } from "../domain/cruise";
import type { DeveloperLog } from "./developerLog";
import type { RuntimeReviewService } from "../app/runtimeReview";
import { registerReviewIpc } from "./reviewIpc";
import { registerModelSettingsIpc } from "./modelSettingsIpc";
import type { ModelSettingsService } from "./modelSettingsService";
import { exportManuscriptSchema, type ExportManuscriptInput, type ExportResult } from "../shared/export";
import { channels } from "../shared/channels";
import type { StuckDraft, StuckQuestion, StuckSaveResult } from "../shared/stuck";
import type { RuntimeActivityEvent } from "../runtime/types";
import type { GraphKind, StoryData, StoryTaskInput } from "../shared/story";
import {
  addTagSchema,
  updateTagSchema,
  cancelStuckSchema,
  clearMemorySchema,
  closeReadySchema,
  createDocumentSchema,
  createProjectSchema,
  deleteTagSchema,
  editorPreferencesSchema,
  getDocumentRecoverySchema,
  getMemorySchema,
  graphMaintenanceSchema,
  storyDataSchema,
  storyRequestSchema,
  storyTaskSchema,
  listTrashedDocumentsSchema,
  listTrashedTagsSchema,
  moveDocumentToTrashSchema,
  openProjectSchema,
  renameDocumentSchema,
  restoreDocumentSchema,
  restoreTagSchema,
  resolveDocumentRecoverySchema,
  replyStuckSchema,
  saveDocumentSchema,
  saveStuckSchema,
  sessionSchema,
  startStuckSchema,
  stuckActivityMessageSchema,
  updateStoryInfoSchema,
  getCruiseSchema,
  updateCruiseSettingsSchema,
  cruiseStatusSchema,
  getDeveloperLogSchema,
  developerLogEventSchema,
  developerLogSnapshotSchema
} from "../shared/ipc";

type Services = {
  story: {
    get(projectId: string, section: StoryData["section"]): StoryData;
    setGraphMaintenance(projectId: string, kind: GraphKind, enabled: boolean): void;
    run(projectId: string, input: StoryTaskInput, signal: AbortSignal): Promise<void>;
  };
  project: ProjectService;
  document: DocumentService;
  stuck: {
    start(input: { documentId: string; from: number; to: number; quote: string; difficulty: string; sessionId?: string }, signal?: AbortSignal, onActivity?: (event: RuntimeActivityEvent) => void): Promise<StuckQuestion>;
    reply(sessionId: string, answer: string, signal?: AbortSignal, onActivity?: (event: RuntimeActivityEvent) => void): Promise<StuckDraft>;
    save(sessionId: string, draftId: string): StuckSaveResult;
    discard(sessionId: string): void;
    discardAll(): void;
  };
  tag: TagService;
  memory: ProjectMemoryService;
  preferences: PreferenceService;
  storyInfo: StoryInfoService;
  cruise: CruiseController;
  cruiseDisclosure: CruiseDisclosure;
  modelSettings?: ModelSettingsService;
  developerLog?: DeveloperLog;
  review: RuntimeReviewService;
  exportManuscript: (input: ExportManuscriptInput) => Promise<ExportResult>;
  revealExport(): void;
};

function assertSender(event: IpcMainInvokeEvent, window: BrowserWindow): void {
  if (event.sender.id !== window.webContents.id || event.senderFrame !== event.sender.mainFrame) {
    throw new Error("IPC sender is not allowed");
  }
}

export function registerIpc(window: BrowserWindow, services: Services, closeWindow: (quit: boolean) => void): void {
  if (services.modelSettings) registerModelSettingsIpc(window, services.modelSettings);
  const cancelReviews = registerReviewIpc(window, services.review, services.cruise);
  let storyTask: { requestId: string; controller: AbortController; done: Promise<void> } | undefined;
  const cancelStory = async () => {
    const task = storyTask;
    task?.controller.abort();
    await task?.done.catch(() => undefined);
  };
  ipcMain.handle(channels.getStoryData, (event, value: unknown) => {
    assertSender(event, window);
    const { projectId, section } = storyDataSchema.parse(value);
    return services.story.get(projectId, section);
  });
  ipcMain.handle(channels.setGraphMaintenance, (event, value: unknown) => {
    assertSender(event, window);
    const { projectId, kind, enabled } = graphMaintenanceSchema.parse(value);
    services.story.setGraphMaintenance(projectId, kind, enabled);
    services.cruise.modelChanged();
  });
  ipcMain.handle(channels.runStoryTask, async (event, value: unknown) => {
    assertSender(event, window);
    const { projectId, requestId, input } = storyTaskSchema.parse(value);
    if (storyTask) throw new Error("请先结束当前任务。");
    const controller = new AbortController();
    const done = services.cruise.beginInteractive(projectId).then(async () => {
      try {
        await services.story.run(projectId, input, controller.signal);
      } finally {
        services.cruise.endInteractive(projectId);
      }
    }).finally(() => { storyTask = undefined; });
    storyTask = { requestId, controller, done };
    return done;
  });
  ipcMain.handle(channels.cancelStoryTask, (event, value: unknown) => {
    assertSender(event, window);
    if (storyRequestSchema.parse(value).requestId === storyTask?.requestId) return cancelStory();
  });
  ipcMain.handle(channels.exportManuscript, (event, value: unknown) => {
    assertSender(event, window);
    return services.exportManuscript(exportManuscriptSchema.parse(value));
  });
  ipcMain.handle(channels.revealExport, (event) => {
    assertSender(event, window);
    services.revealExport();
  });
  const activeStuck = new Map<string, { controller: AbortController; sessionId?: string; done: Promise<void> }>();
  const interactiveProjects = new Map<string, string>();
  const releaseStuck = (sessionId: string): void => {
    const projectId = interactiveProjects.get(sessionId);
    interactiveProjects.delete(sessionId);
    if (projectId) services.cruise.endInteractive(projectId);
  };
  const cancelStucks = async (): Promise<void> => {
    const pending = [...activeStuck.values()];
    for (const request of pending) request.controller.abort();
    services.stuck.discardAll();
    await Promise.all(pending.map((request) => request.done));
    for (const sessionId of interactiveProjects.keys()) releaseStuck(sessionId);
  };
  const runStuck = async <T>(requestId: string, sessionId: string | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (activeStuck.has(requestId)) throw new Error("Duplicate Stuck request ID");
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    activeStuck.set(requestId, { controller, sessionId, done });
    try {
      return await operation(controller.signal);
    } finally {
      try {
        if (controller.signal.aborted && sessionId) {
          services.stuck.discard(sessionId);
          releaseStuck(sessionId);
        }
      } finally {
        activeStuck.delete(requestId);
        finish();
      }
    }
  };
  ipcMain.handle(channels.listProjects, (event) => {
    assertSender(event, window);
    return services.project.list();
  });
  ipcMain.handle(channels.lastOpenedProject, (event) => {
    assertSender(event, window);
    return services.project.lastOpened();
  });
  ipcMain.handle(channels.openProject, async (event, value: unknown) => {
    assertSender(event, window);
    const projectId = openProjectSchema.parse(value).projectId;
    await Promise.all([cancelReviews(), cancelStory(), projectId !== services.project.lastOpened() ? cancelStucks() : Promise.resolve()]);
    await services.cruise.activate(projectId);
    const result = services.project.open(projectId);
    return result;
  });
  let pendingImport: Awaited<ReturnType<typeof chooseManuscript>> = null;
  ipcMain.handle(channels.previewImport, async (event) => {
    assertSender(event, window);
    pendingImport = await chooseManuscript(window);
    return pendingImport?.preview ?? null;
  });
  ipcMain.handle(channels.cancelImport, (event) => {
    assertSender(event, window);
    pendingImport = null;
  });
  ipcMain.handle(channels.createProject, async (event, value: unknown) => {
    assertSender(event, window);
    const input = createProjectSchema.parse(value);
    await Promise.all([cancelReviews(), cancelStory(), cancelStucks()]);
    const source = input.importId ? pendingImport : null;
    if (input.importId && source?.preview.id !== input.importId) throw new Error("请重新选择文稿。");
    const documents = source && input.template === "chapters" ? source.chapters
      : source ? [{ title: "", content: source.single }] : undefined;
    if (documents?.length === 0) throw new Error("没有识别到章节。");
    const result = services.project.create(input.template, input.projectTitle, documents);
    pendingImport = null;
    await services.cruise.activate(result.project.id);
    return result;
  });
  ipcMain.handle(channels.saveDocument, (event, value: unknown) => {
    assertSender(event, window);
    const input = saveDocumentSchema.parse(value);
    try {
      const result = services.document.save(input.id, input.content, input.expectedRevision, input.baseContent);
      if (result.status === "saved") services.cruise.noteSuccessfulSave(result.document.projectId, input.id);
      else services.cruise.noteSaveFailure(result.document.projectId, input.id);
      return result;
    } catch (error) {
      const document = services.document.get(input.id);
      if (document) services.cruise.noteSaveFailure(document.projectId, input.id);
      throw error;
    }
  });
  ipcMain.handle(channels.getDocumentRecovery, (event, value: unknown) => {
    assertSender(event, window);
    const input = getDocumentRecoverySchema.parse(value);
    return services.document.recovery(input.projectId, input.documentId);
  });
  ipcMain.handle(channels.resolveDocumentRecovery, (event, value: unknown) => {
    assertSender(event, window);
    const input = resolveDocumentRecoverySchema.parse(value);
    const result = services.document.resolveRecovery(input.projectId, input.documentId, input.action, input.expectedRevision);
    services.cruise.noteSuccessfulSave(input.projectId, input.documentId);
    return result;
  });
  ipcMain.handle(channels.createDocument, (event, value: unknown) => {
    assertSender(event, window);
    const input = createDocumentSchema.parse(value);
    return services.document.create(input.projectId, input.afterDocumentId, input.expectedStructureRevision);
  });
  ipcMain.handle(channels.renameDocument, (event, value: unknown) => {
    assertSender(event, window);
    const input = renameDocumentSchema.parse(value);
    return services.document.rename(input.projectId, input.documentId, input.title, input.expectedStructureRevision);
  });
  ipcMain.handle(channels.listTrashedDocuments, (event, value: unknown) => {
    assertSender(event, window);
    return services.document.listTrash(listTrashedDocumentsSchema.parse(value).projectId);
  });
  ipcMain.handle(channels.moveDocumentToTrash, (event, value: unknown) => {
    assertSender(event, window);
    const input = moveDocumentToTrashSchema.parse(value);
    const result = services.document.moveToTrash(input.projectId, input.documentId, input.expectedStructureRevision);
    services.stuck.discardAll();
    return result;
  });
  ipcMain.handle(channels.restoreDocument, (event, value: unknown) => {
    assertSender(event, window);
    const input = restoreDocumentSchema.parse(value);
    return services.document.restore(input.projectId, input.documentId, input.expectedStructureRevision);
  });
  ipcMain.handle(channels.updateStoryInfo, (event, value: unknown) => {
    assertSender(event, window);
    const input = updateStoryInfoSchema.parse(value);
    return services.storyInfo.update(input.projectId, input.title, input.description, input.expectedRevision);
  });
  ipcMain.handle(channels.getEditorPreferences, (event) => {
    assertSender(event, window);
    return services.preferences.getEditor();
  });
  ipcMain.handle(channels.updateEditorPreferences, (event, value: unknown) => {
    assertSender(event, window);
    return services.preferences.updateEditor(editorPreferencesSchema.parse(value));
  });
  ipcMain.handle(channels.closeReady, async (event, value: unknown) => {
    assertSender(event, window);
    const input = closeReadySchema.parse(value);
    await Promise.all([cancelReviews(), cancelStory(), cancelStucks()]);
    services.review.flushReports();
    const projectId = services.project.lastOpened();
    if (projectId) await services.cruise.deactivate(projectId);
    closeWindow(input?.quit ?? false);
  });
  ipcMain.handle(channels.toggleFullScreen, (event) => {
    assertSender(event, window);
    window.setFullScreen(!window.isFullScreen());
  });
  ipcMain.handle(channels.selectionMenu, (event) => {
    assertSender(event, window);
    return new Promise((resolve) => {
      const menu = Menu.buildFromTemplate([
        { label: "删除线", accelerator: "Ctrl+Shift+S", click: () => resolve("strike") },
        { label: "段落居中", accelerator: "Ctrl+E", click: () => resolve("center") },
        { label: "添加批注", accelerator: "Ctrl+Alt+M", click: () => resolve("note") },
        { type: "separator" },
        { label: "剪切", role: "cut" },
        { label: "复制", role: "copy" },
        { label: "粘贴", role: "paste" },
        { label: "全选", role: "selectAll" }
      ]);
      menu.popup({ window, callback: () => resolve(null) });
    });
  });
  ipcMain.handle(channels.addTag, (event, value: unknown) => {
    assertSender(event, window);
    return services.tag.add(addTagSchema.parse(value));
  });
  ipcMain.handle(channels.updateTag, (event, value: unknown) => {
    assertSender(event, window);
    const { projectId, id, text } = updateTagSchema.parse(value);
    return services.tag.update(projectId, id, text);
  });
  ipcMain.handle(channels.deleteTag, (event, value: unknown) => {
    assertSender(event, window);
    const input = deleteTagSchema.parse(value);
    services.tag.delete(input.projectId, input.id);
    services.stuck.discardAll();
  });
  ipcMain.handle(channels.listTrashedTags, (event, value: unknown) => {
    assertSender(event, window);
    return services.tag.listTrash(listTrashedTagsSchema.parse(value).projectId);
  });
  ipcMain.handle(channels.restoreTag, (event, value: unknown) => {
    assertSender(event, window);
    const input = restoreTagSchema.parse(value);
    return services.tag.restore(input.projectId, input.id);
  });
  ipcMain.handle(channels.startStuck, async (event, value: unknown) => {
    assertSender(event, window);
    const input = startStuckSchema.parse(value);
    const projector = new StuckActivityProjector("question", (activity) => {
      if (!window.webContents.isDestroyed()) window.webContents.send(
        channels.stuckActivity,
        stuckActivityMessageSchema.parse({ requestId: input.requestId, activity })
      );
    });
    const document = services.document.get(input.documentId);
    if (!document) throw new Error("Document not found");
    return runStuck(input.requestId, input.sessionId, async (signal) => {
      let admitted = false;
      try {
        await services.cruise.beginInteractive(document.projectId);
        admitted = true;
        interactiveProjects.set(input.sessionId, document.projectId);
        if (signal.aborted) throw new Error("Stuck cancelled");
        const result = await services.stuck.start(input, signal, (event) => projector.accept(event));
        if (signal.aborted) throw new Error("Stuck cancelled");
        projector.finish();
        return result;
      } catch (error) {
        projector.fail();
        if (admitted) releaseStuck(input.sessionId);
        throw error;
      }
    });
  });
  ipcMain.handle(channels.replyStuck, async (event, value: unknown) => {
    assertSender(event, window);
    const input = replyStuckSchema.parse(value);
    const projector = new StuckActivityProjector("note", (activity) => {
      if (!window.webContents.isDestroyed()) window.webContents.send(
        channels.stuckActivity,
        stuckActivityMessageSchema.parse({ requestId: input.requestId, activity })
      );
    });
    return runStuck(input.requestId, input.sessionId, async (signal) => {
      try {
        const result = await services.stuck.reply(input.sessionId, input.text, signal, (event) => projector.accept(event));
        projector.finish();
        return result;
      } catch (error) {
        projector.fail();
        throw error;
      }
    });
  });
  ipcMain.handle(channels.cancelStuck, (event, value: unknown) => {
    assertSender(event, window);
    const input = cancelStuckSchema.parse(value);
    const active = activeStuck.get(input.requestId);
    active?.controller.abort();
    if (active?.sessionId) services.stuck.discard(active.sessionId);
  });
  ipcMain.handle(channels.saveStuck, (event, value: unknown) => {
    assertSender(event, window);
    const input = saveStuckSchema.parse(value);
    const result = services.stuck.save(input.sessionId, input.draftId);
    const projectId = interactiveProjects.get(input.sessionId) ?? result.annotation.projectId;
    interactiveProjects.delete(input.sessionId);
    services.cruise.endInteractive(projectId);
    return result;
  });
  ipcMain.handle(channels.discardStuck, (event, value: unknown) => {
    assertSender(event, window);
    const sessionId = sessionSchema.parse(value).sessionId;
    services.stuck.discard(sessionId);
    const pending = [...activeStuck.values()].filter((request) => request.sessionId === sessionId);
    for (const request of pending) request.controller.abort();
    // An active request releases admission only after its workspace is closed.
    if (pending.length === 0) releaseStuck(sessionId);
  });
  ipcMain.handle(channels.getMemory, (event, value: unknown) => {
    assertSender(event, window);
    return services.memory.get(getMemorySchema.parse(value).projectId);
  });
  ipcMain.handle(channels.clearMemory, (event, value: unknown) => {
    assertSender(event, window);
    const input = clearMemorySchema.parse(value);
    return services.memory.clear(input.projectId, input.expectedGeneration, input.expectedFiles);
  });
  ipcMain.handle(channels.getCruiseSettings, (event, value: unknown) => {
    assertSender(event, window);
    const { projectId } = getCruiseSchema.parse(value);
    return { settings: services.cruise.settings(projectId), disclosure: services.modelSettings?.disclosure() ?? services.cruiseDisclosure };
  });
  ipcMain.handle(channels.updateCruiseSettings, async (event, value: unknown) => {
    assertSender(event, window);
    const input = updateCruiseSettingsSchema.parse(value);
    const update = () => services.cruise.updateSettings(input.projectId, input.mode, input.confirmed, input.intervalMinutes);
    return input.mode === "quiet" && services.modelSettings
      ? services.modelSettings.updateCruise(input.expectedModelRevision, update)
      : update();
  });
  ipcMain.handle(channels.getCruiseStatus, (event, value: unknown) => {
    assertSender(event, window);
    return cruiseStatusSchema.parse(services.cruise.status(getCruiseSchema.parse(value).projectId));
  });
  ipcMain.handle(channels.cancelCruise, async (event, value: unknown) => {
    assertSender(event, window);
    const input = getCruiseSchema.parse(value);
    await Promise.all([cancelReviews(), cancelStory(), cancelStucks()]);
    await services.cruise.deactivate(input.projectId);
  });
  ipcMain.handle(channels.getDeveloperLog, (event, value: unknown) => {
    assertSender(event, window);
    const input = getDeveloperLogSchema.parse(value);
    return developerLogSnapshotSchema.parse(services.developerLog?.snapshot(input.projectId) ?? { available: false, events: [] });
  });
  const stopCruiseStatus = services.cruise.subscribe((status) => {
    if (!window.webContents.isDestroyed()) window.webContents.send(channels.cruiseStatus, cruiseStatusSchema.parse(status));
  });
  const stopDeveloperLog = services.developerLog?.subscribe((entry) => {
    if (!window.webContents.isDestroyed()) window.webContents.send(channels.developerLogEvent, developerLogEventSchema.parse(entry));
  });
  window.once("closed", () => {
    void cancelReviews();
    void cancelStory();
    for (const active of activeStuck.values()) active.controller.abort();
    activeStuck.clear();
    services.stuck.discardAll();
    interactiveProjects.clear();
    stopCruiseStatus();
    stopDeveloperLog?.();
    const projectId = services.project.lastOpened();
    if (projectId) void services.cruise.deactivate(projectId);
  });
}

export function clearIpc(): void {
  Object.values(channels).forEach((channel) => ipcMain.removeHandler(channel));
}
