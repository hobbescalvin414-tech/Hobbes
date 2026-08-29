import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type { DocumentService } from "../app/documentService";
import type { ProjectService } from "../app/projectService";
import type { StuckService } from "../app/stuckService";
import type { TagService } from "../app/tagService";
import { channels } from "../shared/channels";
import {
  addTagSchema,
  deleteTagSchema,
  replyStuckSchema,
  saveDocumentSchema,
  sessionSchema,
  startStuckSchema
} from "../shared/ipc";

type Services = {
  project: ProjectService;
  document: DocumentService;
  stuck: StuckService;
  tag: TagService;
};

function assertSender(event: IpcMainInvokeEvent, window: BrowserWindow): void {
  if (event.sender.id !== window.webContents.id || event.senderFrame !== event.sender.mainFrame) {
    throw new Error("IPC sender is not allowed");
  }
}

export function registerIpc(window: BrowserWindow, services: Services, closeWindow: () => void): void {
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
    return services.stuck.start(startStuckSchema.parse(value));
  });
  ipcMain.handle(channels.replyStuck, async (event, value: unknown) => {
    assertSender(event, window);
    const input = replyStuckSchema.parse(value);
    return services.stuck.reply(input.sessionId, input.text);
  });
  ipcMain.handle(channels.saveStuck, (event, value: unknown) => {
    assertSender(event, window);
    return services.stuck.save(sessionSchema.parse(value).sessionId);
  });
  ipcMain.handle(channels.discardStuck, (event, value: unknown) => {
    assertSender(event, window);
    services.stuck.discard(sessionSchema.parse(value).sessionId);
  });
}

export function clearIpc(): void {
  Object.values(channels).forEach((channel) => ipcMain.removeHandler(channel));
}
