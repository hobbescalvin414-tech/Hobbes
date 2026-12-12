import { windowIpc } from "./windowIpc";
import type { BrowserWindow } from "electron";
import type { z } from "zod";
import { channels } from "../shared/channels";
import { modelDraftSchema, modelRequestSchema, modelRevisionSchema, modelTestSchema, saveModelSettingsSchema } from "../shared/modelSettings";
import type { ModelSettingsService } from "./modelSettingsService";

export function registerModelSettingsIpc(window: BrowserWindow, service: ModelSettingsService): void {
  const handle = windowIpc(window);
  const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value);
    if (!result.success) throw new Error("模型设置参数无效。");
    return result.data;
  };
  handle(channels.getModelSettings, async () => { await service.initialize(); return service.view(); });
  handle(channels.saveModelSettings, (value) => service.save(parse(saveModelSettingsSchema, value)));
  handle(channels.deleteModelKey, (value) => service.deleteKey(parse(modelRevisionSchema, value).expectedRevision));
  handle(channels.listModels, (value) => service.listModels(parse(modelDraftSchema, value)));
  handle(channels.testModelSettings, (value) => service.test(parse(modelTestSchema, value)));
  handle(channels.cancelModelTest, (value) => { service.cancel(parse(modelRequestSchema, value).requestId); });
  window.webContents.once("destroyed", () => service.cancelAll());
}
