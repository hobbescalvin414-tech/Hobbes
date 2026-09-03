import { app, BrowserWindow } from "electron";
import { join } from "node:path";
import { DocumentService } from "../app/documentService";
import { ProjectService } from "../app/projectService";
import { RuntimeStuckService } from "../app/runtimeStuck";
import { TagService } from "../app/tagService";
import { ProjectMemoryService } from "../app/projectMemory";
import { PreferenceService } from "../app/preferenceService";
import { StoryInfoService } from "../app/storyInfoService";
import { channels } from "../shared/channels";
import { SqliteStore } from "../storage/SqliteStore";
import { AgentRuntime } from "../runtime/runtime";
import { createProjectContextContributors, createProjectReadTools, createStoreProjectReader } from "../runtime/projectContext";
import { createMemoryTools } from "../runtime/memoryTools";
import { stuckSessionContextContributor } from "../runtime/stuckTasks";
import { MemoryService } from "../app/memory/MemoryService";
import { clearIpc, registerIpc } from "./ipc";
import { createConfiguredRuntimeProvider, FileModelConfigSource } from "./modelConfig";
import { createDevelopmentReasoningLog } from "./reasoningLog";
import { cleanExpiredRuntimeJournals, scheduleRuntimeJournalCleanup } from "./runtimeJournalCleanup";
import { createWindow } from "./window";

let closeStore: (() => void) | null = null;
let stopRuntimeJournalCleanup: (() => void) | null = null;

app.whenReady().then(async () => {
  const store = new SqliteStore(join(app.getPath("userData"), "hobbes.sqlite"));
  closeStore = () => store.close();
  await cleanExpiredRuntimeJournals(store);
  stopRuntimeJournalCleanup = scheduleRuntimeJournalCleanup(store);
  const provider = await createConfiguredRuntimeProvider(
    new FileModelConfigSource(join(app.getPath("userData"), "config.json")),
    app.isPackaged
      ? {}
      : { reasoningLog: createDevelopmentReasoningLog(join(app.getPath("userData"), "logs", "reasoning.ndjson")) }
  );
  const projectReader = createStoreProjectReader(store);
  const agentMemory = new MemoryService(store);
  const runtime = new AgentRuntime({
    provider,
    tools: [...createProjectReadTools(projectReader), ...createMemoryTools(agentMemory)],
    contextContributors: [...createProjectContextContributors(projectReader), stuckSessionContextContributor],
    executionJournal: store,
    contentReferenceStore: store,
    auditLog: store
  });
  const services = {
    project: new ProjectService(store),
    document: new DocumentService(store),
    stuck: new RuntimeStuckService(store, runtime, agentMemory),
    tag: new TagService(store),
    memory: new ProjectMemoryService(store),
    preferences: new PreferenceService(store),
    storyInfo: new StoryInfoService(store)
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
  stopRuntimeJournalCleanup?.();
  stopRuntimeJournalCleanup = null;
  closeStore?.();
  closeStore = null;
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
