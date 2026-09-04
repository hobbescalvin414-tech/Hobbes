import { app, BrowserWindow, powerMonitor } from "electron";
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
import { CruiseController, createMemoryMaintenanceCruiseTask } from "../app/cruise";
import { DeveloperLog } from "./developerLog";

let closeStore: (() => void) | null = null;
let stopRuntimeJournalCleanup: (() => void) | null = null;

app.whenReady().then(async () => {
  const store = new SqliteStore(join(app.getPath("userData"), "hobbes.sqlite"));
  closeStore = () => store.close();
  await cleanExpiredRuntimeJournals(store);
  stopRuntimeJournalCleanup = scheduleRuntimeJournalCleanup(store);
  const developerLog = app.isPackaged ? undefined : new DeveloperLog();
  const provider = await createConfiguredRuntimeProvider(
    new FileModelConfigSource(join(app.getPath("userData"), "config.json")),
    app.isPackaged
      ? {}
      : { reasoningLog: createDevelopmentReasoningLog(
          join(app.getPath("userData"), "logs", "reasoning.ndjson"),
          (entry) => developerLog?.recordReasoning(entry)
        ) }
  );
  const projectReader = createStoreProjectReader(store);
  const agentMemory = new MemoryService(store);
  const runtime = new AgentRuntime({
    provider,
    tools: [...createProjectReadTools(projectReader), ...createMemoryTools(agentMemory)],
    contextContributors: [...createProjectContextContributors(projectReader), stuckSessionContextContributor],
    executionJournal: store,
    contentReferenceStore: store,
    auditLog: store,
    traceSink: developerLog
  });
  const cruise = new CruiseController(
    store,
    [createMemoryMaintenanceCruiseTask(runtime, agentMemory)],
    undefined,
    undefined,
    (event) => developerLog?.recordCruise(event)
  );
  powerMonitor.on("suspend", () => cruise.setSystemAvailable(false));
  powerMonitor.on("lock-screen", () => cruise.setSystemAvailable(false));
  powerMonitor.on("resume", () => cruise.setSystemAvailable(true));
  powerMonitor.on("unlock-screen", () => cruise.setSystemAvailable(true));
  const services = {
    project: new ProjectService(store),
    document: new DocumentService(store),
    stuck: new RuntimeStuckService(store, runtime, agentMemory),
    tag: new TagService(store),
    memory: new ProjectMemoryService(store),
    preferences: new PreferenceService(store),
    storyInfo: new StoryInfoService(store),
    cruise,
    developerLog,
    cruiseDisclosure: {
      provider: provider.id,
      model: provider.model,
      sentData: ["活动正文", "StoryInfo", "活动作者批注", "相关 Project Memory"],
      excludedData: ["废稿", "recovery", "其他项目", "界面偏好", "API key"],
      notice: "安静巡航会向外部模型发送上述项目内容，Provider 可能缓存或保留输入，并会产生额外费用。关闭巡航会取消当前任务并阻止新请求。"
    }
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
