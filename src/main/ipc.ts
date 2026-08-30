import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type { DocumentService } from "../app/documentService";
import type { ProjectService } from "../app/projectService";
import { StuckActivityProjector } from "../app/stuckActivity";
import type { TagService } from "../app/tagService";
import type { ProjectMemoryService } from "../app/projectMemory";
import { channels } from "../shared/channels";
import type { StuckDraft, StuckQuestion, StuckSaveResult } from "../shared/stuck";
import type { RuntimeActivityEvent } from "../runtime/types";
import {
  addTagSchema,
  cancelStuckSchema,
  clearMemorySchema,
  correctMemorySchema,
  deleteTagSchema,
  forgetMemorySchema,
  replyStuckSchema,
  saveDocumentSchema,
  saveStuckSchema,
  sessionSchema,
  startStuckSchema,
  stuckActivityMessageSchema,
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
  ipcMain.handle(channels.openProject, (event) => {
    assertSender(event, window);
    return services.project.open();
  });
  ipcMain.handle(channels.saveDocument, (event, value: unknown) => {
    assertSender(event, window);
    const input = saveDocumentSchema.parse(value);
    return services.document.save(input.id, input.content, input.expectedRevision);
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
    services.tag.delete(deleteTagSchema.parse(value).id);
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
