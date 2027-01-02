import { open, unlink } from "node:fs/promises";
import type { AuthorProfiles } from "../app/authorProfiles";
import { observeWindow, windowIpc } from "./windowIpc";
import { writingBatchSchema } from "../shared/writing";
import type { WritingHistory } from "../storage/writingHistory";
import { dialog, ipcMain, Menu, type BrowserWindow } from "electron";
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
import { registerLibraryIpc } from "./libraryIpc";
import type { Library } from "../app/library";
import { registerCharacterIpc } from "./characterIpc";
import type { CharacterReports } from "../app/characterReports";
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
  clearMemorySchema, profileSchema,
  closeReadySchema,
  createDocumentSchema,
  createProjectSchema,
  deleteTagSchema,
  editorPreferencesSchema,
  getMemorySchema,
  graphMaintenanceSchema,
  storyDataSchema,
  storyRequestSchema,
  storyTaskSchema,
  listTrashedDocumentsSchema,
  listTrashedTagsSchema,
  moveDocumentToTrashSchema,
  openProjectSchema,
  renameProjectSchema,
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

import { chatCommand } from "../shared/chat";
import type { Chat } from "../app/chat";

type Services = {
  chat?:Chat;
  profiles?: AuthorProfiles;
  writingHistory?: WritingHistory;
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
  characters: CharacterReports;
  library?: Library;
  exportManuscript: (input: ExportManuscriptInput) => Promise<ExportResult>;
  revealExport(): void;
};

export function registerIpc(window: BrowserWindow, services: Services, closeWindow: (quit: boolean) => void): void {
  if (services.developerLog) observeWindow(window, services.developerLog, () => services.project.lastOpened());
  const handle = windowIpc(window);
  let chatProject:string|null=null;
  if(services.chat)handle(channels.chat,async value=>{
    const {projectId,input}=chatCommand.parse(value);
    if(chatProject!==projectId||services.project.lastOpened()!==projectId)throw Error("项目已切换");
    const result=await services.chat!.command(projectId,input,event=>{
      if(!window.webContents.isDestroyed()&&services.project.lastOpened()===projectId)window.webContents.send(channels.chatProgress,event);
    });
    if(chatProject!==projectId||services.project.lastOpened()!==projectId)throw Error("项目已切换");
    if(result.annotation)services.cruise.noteProfileInput(projectId);
    return result;
  });
  if (services.modelSettings) registerModelSettingsIpc(window, services.modelSettings);
  const stopLibrary = services.library && registerLibraryIpc(window, services.library, () => services.project.lastOpened(), id => {services.chat?.revoke(id); services.cruise.noteProfileInput(id);});
  const stopReviews = registerReviewIpc(window, services.review, services.cruise);
  const cancelCharacter = registerCharacterIpc(window, services.characters, services.cruise, () => services.project.lastOpened());
  const cancelReviews = () => { chatProject=null; services.chat?.stop(); stopLibrary?.(); return Promise.all([stopReviews(), cancelCharacter()]); };
  let storyTask: { requestId: string; controller: AbortController; done: Promise<void> } | undefined;
  const cancelStory = async () => {
    const task = storyTask;
    task?.controller.abort();
    await task?.done.catch(() => undefined);
  };
  handle(channels.getStoryData, (value) => {
    const { projectId, section } = storyDataSchema.parse(value);
    return services.story.get(projectId, section);
  });
  handle(channels.setGraphMaintenance, (value) => {
    const { projectId, kind, enabled } = graphMaintenanceSchema.parse(value);
    services.story.setGraphMaintenance(projectId, kind, enabled);
    services.cruise.modelChanged();
  });
  handle(channels.runStoryTask, async (value) => {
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
  handle(channels.cancelStoryTask, (value) => {
    if (storyRequestSchema.parse(value).requestId === storyTask?.requestId) return cancelStory();
  });
  handle(channels.exportManuscript, (value) => {
    return services.exportManuscript(exportManuscriptSchema.parse(value));
  });
  handle(channels.revealExport, () => {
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
  handle(channels.listProjects, () => {
    return services.project.list();
  });
  handle(channels.renameProject, (value) => {
    const { projectId, title } = renameProjectSchema.parse(value);
    services.project.rename(projectId, title);
  });
  handle(channels.listTrashedProjects, () => services.project.trashed());
  handle(channels.trashProject, async (value) => {
    const { projectId } = openProjectSchema.parse(value);
    services.characters?.flush();
    services.review.flushReports();
    stopLibrary?.();
    if (projectId === services.project.lastOpened()) await cancelCharacter();
    services.library?.cancelProject(projectId);
    services.chat?.stop(projectId);
    services.project.trash(projectId);
  });
  handle(channels.restoreProject, (value) => services.project.restore(openProjectSchema.parse(value).projectId));
  handle(channels.deleteProject, (value) => {
    const { projectId } = openProjectSchema.parse(value);
    services.project.delete(projectId);
    services.developerLog?.remove(projectId);
  });
  handle(channels.writingActivity, () => services.project.writingActivity());
  handle(channels.lastOpenedProject, () => {
    return services.project.lastOpened();
  });
  handle(channels.openProject, async (value) => {
    const projectId = openProjectSchema.parse(value).projectId;
    await Promise.all([cancelReviews(), cancelStory(), projectId !== services.project.lastOpened() ? cancelStucks() : Promise.resolve()]);
    await services.cruise.activate(projectId);
    const opened=services.project.open(projectId);
    chatProject=projectId;
    return opened;
  });
  let pendingImport: Awaited<ReturnType<typeof chooseManuscript>> = null;
  handle(channels.previewImport, async () => {
    pendingImport = await chooseManuscript(window);
    return pendingImport?.preview ?? null;
  });
  handle(channels.cancelImport, () => {
    pendingImport = null;
  });
  handle(channels.createProject, async (value) => {
    const input = createProjectSchema.parse(value);
    await Promise.all([cancelReviews(), cancelStory(), cancelStucks()]);
    const source = input.importId ? pendingImport : null;
    if (input.importId && source?.preview.id !== input.importId) throw new Error("请重新选择文稿。");
    const documents = source && input.template === "chapters" ? source.chapters
      : source ? [{ title: "", content: source.single }] : undefined;
    if (documents?.length === 0) throw new Error("没有识别到章节。");
    const result = services.project.create(input.template, input.projectTitle, documents);
    if (documents) services.writingHistory?.baseline(result.documents, "import");
    pendingImport = null;
    await services.cruise.activate(result.project.id);
    chatProject=result.project.id;
    return result;
  });
  handle(channels.recordWriting, (value) => {
    const parsed = writingBatchSchema.safeParse(value);
    if (!parsed.success) throw new Error("创作记录格式有误。");
    const captured = services.writingHistory?.append(parsed.data) ?? false;
    if (captured && parsed.data.end) services.cruise.noteProfileInput?.(parsed.data.projectId);
    return captured;
  });
  handle(channels.saveDocument, (value) => {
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
  handle(channels.resolveDocumentRecovery, (value) => {
    const input = resolveDocumentRecoverySchema.parse(value);
    const result = services.document.resolveRecovery(input.projectId, input.documentId, input.action, input.expectedRevision);
    if (input.action === "use-recovery") services.writingHistory?.baseline([result], "recovery");
    services.cruise.noteSuccessfulSave(input.projectId, input.documentId);
    return result;
  });
  handle(channels.createDocument, (value) => {
    const input = createDocumentSchema.parse(value);
    return services.document.create(input.projectId, input.afterDocumentId, input.expectedStructureRevision);
  });
  handle(channels.renameDocument, (value) => {
    const input = renameDocumentSchema.parse(value);
    return services.document.rename(input.projectId, input.documentId, input.title, input.expectedStructureRevision);
  });
  handle(channels.listTrashedDocuments, (value) => {
    return services.document.listTrash(listTrashedDocumentsSchema.parse(value).projectId);
  });
  handle(channels.moveDocumentToTrash, async (value) => {
    const input = moveDocumentToTrashSchema.parse(value);
    services.chat?.stop(input.projectId);
    const result = services.document.moveToTrash(input.projectId, input.documentId, input.expectedStructureRevision);
    await cancelStucks();
    return result;
  });
  handle(channels.restoreDocument, (value) => {
    const input = restoreDocumentSchema.parse(value);
    return services.document.restore(input.projectId, input.documentId, input.expectedStructureRevision);
  });
  handle(channels.updateStoryInfo, (value) => {
    const input = updateStoryInfoSchema.parse(value);
    const saved = services.storyInfo.update(input.projectId, input.title, input.description, input.expectedRevision);
    services.cruise.noteProfileInput?.(saved.projectId);
    return saved;
  });
  handle(channels.getEditorPreferences, () => {
    return services.preferences.getEditor();
  });
  handle(channels.updateEditorPreferences, (value) => {
    return services.preferences.updateEditor(editorPreferencesSchema.parse(value));
  });
  handle(channels.closeReady, async (value) => {
    const input = closeReadySchema.parse(value);
    await Promise.all([cancelReviews(), cancelStory(), cancelStucks()]);
    services.characters?.flush();
    services.review.flushReports();
    const projectId = services.project.lastOpened();
    if (projectId) await services.cruise.deactivate(projectId);
    closeWindow(input?.quit ?? false);
  });
  handle(channels.toggleFullScreen, () => {
    window.setFullScreen(!window.isFullScreen());
  });
  handle(channels.selectionMenu, () => {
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
  handle(channels.addTag, (value) => {
    const saved = services.tag.add(addTagSchema.parse(value));
    services.cruise.noteProfileInput?.(saved.projectId);
    return saved;
  });
  handle(channels.updateTag, (value) => {
    const { projectId, id, text } = updateTagSchema.parse(value);
    const saved = services.tag.update(projectId, id, text);
    services.cruise.noteProfileInput?.(saved.projectId);
    return saved;
  });
  handle(channels.deleteTag, async (value) => {
    const input = deleteTagSchema.parse(value);
    services.chat?.stop(input.projectId);
    services.tag.delete(input.projectId, input.id);
    services.cruise.noteProfileInput?.(input.projectId);
    await cancelStucks();
  });
  handle(channels.listTrashedTags, (value) => {
    return services.tag.listTrash(listTrashedTagsSchema.parse(value).projectId);
  });
  handle(channels.restoreTag, (value) => {
    const input = restoreTagSchema.parse(value);
    const saved = services.tag.restore(input.projectId, input.id);
    services.cruise.noteProfileInput?.(saved.projectId);
    return saved;
  });
  handle(channels.startStuck, async (value) => {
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
  handle(channels.replyStuck, async (value) => {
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
  handle(channels.cancelStuck, (value) => {
    const input = cancelStuckSchema.parse(value);
    const active = activeStuck.get(input.requestId);
    active?.controller.abort();
    if (active?.sessionId) services.stuck.discard(active.sessionId);
  });
  handle(channels.saveStuck, (value) => {
    const input = saveStuckSchema.parse(value);
    const result = services.stuck.save(input.sessionId, input.draftId);
    services.cruise.noteProfileInput?.(result.annotation.projectId);
    releaseStuck(input.sessionId);
    return result;
  });
  handle(channels.discardStuck, (value) => {
    const sessionId = sessionSchema.parse(value).sessionId;
    services.stuck.discard(sessionId);
    const pending = [...activeStuck.values()].filter((request) => request.sessionId === sessionId);
    for (const request of pending) request.controller.abort();
    // An active request releases admission only after its workspace is closed.
    if (pending.length === 0) releaseStuck(sessionId);
  });
  handle(channels.getMemory, (value) => {
    return services.memory.get(getMemorySchema.parse(value).projectId);
  });
  handle(channels.authorProfile, value => {
    const input = profileSchema.parse(value);
    if (!services.profiles || services.project.lastOpened() !== input.projectId) throw new Error("项目已切换");
    if (input.action === "inspect") {
      if (!services.developerLog?.development) throw new Error("开发者模式未开启");
      return services.profiles.inspect(input.projectId);
    }
    services.chat?.stop(input.projectId);
    services.profiles.correct(input.projectId,input.action === "correct" ? input.text : "");
    if (input.action === "correct") services.cruise.noteProfileInput?.(input.projectId);
  });
  handle(channels.clearMemory, (value) => {
    const input = clearMemorySchema.parse(value);
    services.chat?.stop(input.projectId);
    const cleared = services.memory.clear(input.projectId, input.expectedGeneration, input.expectedFiles);
    services.chat?.revoke(input.projectId);
    services.library?.cancelProject(input.projectId,true);
    return cleared;
  });
  handle(channels.getCruiseSettings, (value) => {
    const { projectId } = getCruiseSchema.parse(value);
    return { settings: services.cruise.settings(projectId), disclosure: services.modelSettings?.disclosure() ?? services.cruiseDisclosure };
  });
  handle(channels.updateCruiseSettings, async (value) => {
    const input = updateCruiseSettingsSchema.parse(value);
    const update = () => services.cruise.updateSettings(input.projectId, input.mode, input.confirmed, input.intervalMinutes);
    return input.mode === "quiet" && services.modelSettings
      ? services.modelSettings.updateCruise(input.expectedModelRevision, update)
      : update();
  });
  handle(channels.getCruiseStatus, (value) => {
    return cruiseStatusSchema.parse(services.cruise.status(getCruiseSchema.parse(value).projectId));
  });
  handle(channels.cancelCruise, async (value) => {
    const input = getCruiseSchema.parse(value);
    await Promise.all([cancelReviews(), cancelStory(), cancelStucks()]);
    await services.cruise.deactivate(input.projectId);
  });
  handle(channels.getDeveloperLog, async (value) => {
    const input = getDeveloperLogSchema.parse(value);
    if (!input.projectId || !services.developerLog) return { available:!!services.developerLog, events:[] };
    if (input.projectId !== services.project.lastOpened()) throw new Error("项目已切换");
    const page = await services.developerLog.page(input.projectId, input);
    if (input.projectId !== services.project.lastOpened()) throw new Error("项目已切换");
    return developerLogSnapshotSchema.parse(page);
  });
  handle(channels.exportDeveloperLog, async value => {
    const filter = getDeveloperLogSchema.parse(value);
    const { projectId } = filter;
    const log = services.developerLog;
    if (!log || !projectId || projectId !== services.project.lastOpened() || filter.source === "reasoning") throw new Error("日志不可导出");
    const choice = await dialog.showSaveDialog(window, {
      defaultPath: `Hobbes-${Date.now()}.jsonl`, filters:[{name:"JSON Lines",extensions:["jsonl"]}]
    });
    if (choice.canceled || !choice.filePath) return null;
    const file = await open(choice.filePath,"wx");
    let completed = false;
    try {
      let count = 0;
      let before: number | undefined;
      do {
        if (projectId !== services.project.lastOpened()) throw new Error("项目已切换");
        const page = await log.page(projectId,{...filter,before});
        if (projectId !== services.project.lastOpened()) throw new Error("项目已切换");
        if (before && !page.persistent) throw new Error("日志库不可用");
        const rows = page.events.filter(item=>item.source !== "reasoning");
        await file.writeFile(rows.map(item=>JSON.stringify(item)+"\n").join(""));
        count += rows.length;
        before = page.next;
      } while (before);
      if (projectId !== services.project.lastOpened()) throw new Error("项目已切换");
      await file.close();
      completed = true;
      return count;
    } finally {
      if (!completed) {
        await file.close().catch(()=>undefined);
        await unlink(choice.filePath);
      }
    }
  });
  const stopCruiseStatus = services.cruise.subscribe((status) => {
    if (!window.webContents.isDestroyed()) window.webContents.send(channels.cruiseStatus, cruiseStatusSchema.parse(status));
  });
  const stopDeveloperLog = services.developerLog?.subscribe((entry) => {
    if (entry.projectId && entry.projectId === services.project.lastOpened() && !window.webContents.isDestroyed()) window.webContents.send(channels.developerLogEvent, developerLogEventSchema.parse(entry));
  });
  window.once("closed", () => {
    void cancelReviews();
    void cancelStory();
    void cancelStucks();
    stopCruiseStatus();
    stopDeveloperLog?.();
    const projectId = services.project.lastOpened();
    if (projectId) void services.cruise.deactivate(projectId);
  });
}

export function clearIpc(): void {
  Object.values(channels).forEach((channel) => ipcMain.removeHandler(channel));
}
