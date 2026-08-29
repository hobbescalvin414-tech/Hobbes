import { app, BrowserWindow } from "electron";
import { join } from "node:path";
import { AgentCore } from "../agent/AgentCore";
import { MockModel } from "../agent/mockModel";
import { createTools } from "../agent/tools";
import { DocumentService } from "../app/documentService";
import { ProjectService } from "../app/projectService";
import { StuckService } from "../app/stuckService";
import { TagService } from "../app/tagService";
import { SqliteStore } from "../storage/SqliteStore";
import { clearIpc, registerIpc } from "./ipc";
import { createWindow } from "./window";

let closeStore: (() => void) | null = null;

app.whenReady().then(() => {
  const store = new SqliteStore(join(app.getPath("userData"), "hobbes.sqlite"));
  closeStore = () => store.close();
  const agent = new AgentCore(new MockModel(), createTools());
  const services = {
    project: new ProjectService(store),
    document: new DocumentService(store),
    stuck: new StuckService(store, agent),
    tag: new TagService(store)
  };
  const openWindow = (): void => {
    clearIpc();
    const window = createWindow();
    registerIpc(window, services);
  };
  openWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      openWindow();
    }
  });
});

app.on("before-quit", () => {
  clearIpc();
  closeStore?.();
  closeStore = null;
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
