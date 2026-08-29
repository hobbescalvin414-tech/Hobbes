import { app, BrowserWindow } from "electron";
import { join } from "node:path";
import { AgentCore } from "../agent/AgentCore";
import { createTools } from "../agent/tools";
import { DocumentService } from "../app/documentService";
import { ProjectService } from "../app/projectService";
import { StuckService } from "../app/stuckService";
import { TagService } from "../app/tagService";
import { ProjectMemoryService } from "../app/projectMemory";
import { channels } from "../shared/channels";
import { SqliteStore } from "../storage/SqliteStore";
import { clearIpc, registerIpc } from "./ipc";
import { createConfiguredModel, FileModelConfigSource } from "./modelConfig";
import { createWindow } from "./window";

let closeStore: (() => void) | null = null;

app.whenReady().then(async () => {
  const store = new SqliteStore(join(app.getPath("userData"), "hobbes.sqlite"));
  closeStore = () => store.close();
  const model = await createConfiguredModel(new FileModelConfigSource(join(app.getPath("userData"), "config.json")));
  const agent = new AgentCore(model, createTools(), store);
  const services = {
    project: new ProjectService(store),
    document: new DocumentService(store),
    stuck: new StuckService(store, agent),
    tag: new TagService(store),
    memory: new ProjectMemoryService(store)
  };
  const openWindow = (): void => {
    clearIpc();
    const window = createWindow();
    let closeAllowed = false;
    window.on("close", (event) => {
      if (closeAllowed || window.webContents.isDestroyed()) return;
      event.preventDefault();
      window.webContents.send(channels.closeRequested);
    });
    registerIpc(window, services, () => {
      closeAllowed = true;
      window.close();
    });
  };
  openWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      openWindow();
    }
  });
});

app.on("will-quit", () => {
  clearIpc();
  closeStore?.();
  closeStore = null;
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
