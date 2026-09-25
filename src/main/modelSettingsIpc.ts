import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type { z } from "zod";
import { channels } from "../shared/channels";
import { modelDraftSchema, modelRequestSchema, modelRevisionSchema, modelTestSchema, saveModelSettingsSchema } from "../shared/modelSettings";
import type { ModelSettingsService } from "./modelSettingsService";

export function registerModelSettingsIpc(window: BrowserWindow, service: ModelSettingsService): void {
  const sender = (event: IpcMainInvokeEvent): void => {
    if (event.sender.id !== window.webContents.id || event.senderFrame !== event.sender.mainFrame) throw new Error("IPC sender is not allowed");
  };
  const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value);
    if (!result.success) throw new Error("模型设置参数无效。");
    return result.data;
  };
  ipcMain.handle(channels.getModelSettings, async (event) => { sender(event); await service.initialize(); return service.view(); });
  ipcMain.handle(channels.saveModelSettings, (event, value: unknown) => { sender(event); return service.save(parse(saveModelSettingsSchema, value)); });
  ipcMain.handle(channels.deleteModelKey, (event, value: unknown) => { sender(event); return service.deleteKey(parse(modelRevisionSchema, value).expectedRevision); });
  ipcMain.handle(channels.listModels, (event, value: unknown) => { sender(event); return service.listModels(parse(modelDraftSchema, value)); });
  ipcMain.handle(channels.testModelSettings, (event, value: unknown) => { sender(event); return service.test(parse(modelTestSchema, value)); });
  ipcMain.handle(channels.cancelModelTest, (event, value: unknown) => { sender(event); service.cancel(parse(modelRequestSchema, value).requestId); });
  window.webContents.once("destroyed", () => service.cancelAll());
}
