import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type { DocumentService } from "../app/documentService";
import type { ProjectService } from "../app/projectService";
import { StuckActivityProjector } from "../app/stuckActivity";
import type { TagService } from "../app/tagService";
import type { ProjectMemoryService } from "../app/projectMemory";
import type { PreferenceService } from "../app/preferenceService";
import type { StoryInfoService } from "../app/storyInfoService";
import { channels } from "../shared/channels";
import type { StuckDraft, StuckQuestion, StuckSaveResult } from "../shared/stuck";
import type { RuntimeActivityEvent } from "../runtime/types";
import {
  addTagSchema,
  cancelStuckSchema,
  clearMemorySchema,
  correctMemorySchema,
  createDocumentSchema,
  createProjectSchema,
  deleteTagSchema,
  editorPreferencesSchema,
  forgetMemorySchema,
  getDocumentRecoverySchema,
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
  undoMemorySchema
} from "../shared/ipc";

type Services = {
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
};

function assertSender(event: IpcMainInvokeEvent, window: BrowserWindow): void {
  if (event.sender.id !== window.webContents.id || event.senderFrame !== event.sender.mainFrame) {
    throw new Error("IPC sender is not allowed");
  }
}

export function registerIpc(window: BrowserWindow, services: Services, closeWindow: () => void): void {
  const activeStuck = new Map<string, { controller: AbortController; sessionId?: string }>();
  const runStuck = async <T>(requestId: string, sessionId: string | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (activeStuck.has(requestId)) throw new Error("Duplicate Stuck request ID");
    const controller = new AbortController();
    activeStuck.set(requestId, { controller, sessionId });
    try {
      return await operation(controller.signal);
    } finally {
      activeStuck.delete(requestId);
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
  ipcMain.handle(channels.openProject, (event, value: unknown) => {
    assertSender(event, window);
    return services.project.open(openProjectSchema.parse(value).projectId);
  });
  ipcMain.handle(channels.createProject, (event, value: unknown) => {
    assertSender(event, window);
    const input = createProjectSchema.parse(value);
    return services.project.create(input.template, input.projectTitle);
  });
  ipcMain.handle(channels.saveDocument, (event, value: unknown) => {
    assertSender(event, window);
    const input = saveDocumentSchema.parse(value);
    return services.document.save(input.id, input.content, input.expectedRevision, input.baseContent);
  });
  ipcMain.handle(channels.getDocumentRecovery, (event, value: unknown) => {
    assertSender(event, window);
    const input = getDocumentRecoverySchema.parse(value);
    return services.document.recovery(input.projectId, input.documentId);
  });
  ipcMain.handle(channels.resolveDocumentRecovery, (event, value: unknown) => {
    assertSender(event, window);
    const input = resolveDocumentRecoverySchema.parse(value);
    return services.document.resolveRecovery(input.projectId, input.documentId, input.action, input.expectedRevision);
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
  ipcMain.handle(channels.closeReady, (event) => {
    assertSender(event, window);
    closeWindow();
  });
  ipcMain.handle(channels.addTag, (event, value: unknown) => {
    assertSender(event, window);
    return services.tag.add(addTagSchema.parse(value));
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
    return runStuck(input.requestId, input.sessionId, async (signal) => {
      try {
        const result = await services.stuck.start(input, signal, (event) => projector.accept(event));
        projector.finish();
        return result;
      } catch (error) {
        projector.fail();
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
    return services.stuck.save(input.sessionId, input.draftId);
  });
  ipcMain.handle(channels.discardStuck, (event, value: unknown) => {
    assertSender(event, window);
    services.stuck.discard(sessionSchema.parse(value).sessionId);
  });
  ipcMain.handle(channels.correctMemory, (event, value: unknown) => {
    assertSender(event, window);
    const input = correctMemorySchema.parse(value);
    return services.memory.correct(input.projectId, input.id, input.statement, input.expectedGeneration);
  });
  ipcMain.handle(channels.forgetMemory, (event, value: unknown) => {
    assertSender(event, window);
    const input = forgetMemorySchema.parse(value);
    return services.memory.forget(input.projectId, input.id, input.expectedGeneration);
  });
  ipcMain.handle(channels.clearMemory, (event, value: unknown) => {
    assertSender(event, window);
    const input = clearMemorySchema.parse(value);
    return services.memory.clear(input.projectId, input.expectedGeneration);
  });
  ipcMain.handle(channels.undoMemory, (event, value: unknown) => {
    assertSender(event, window);
    const input = undoMemorySchema.parse(value);
    return services.memory.undo(input.projectId, input.id);
  });
  window.once("closed", () => {
    for (const active of activeStuck.values()) active.controller.abort();
    activeStuck.clear();
    services.stuck.discardAll();
  });
}

export function clearIpc(): void {
  Object.values(channels).forEach((channel) => ipcMain.removeHandler(channel));
}
