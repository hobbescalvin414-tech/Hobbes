import { app, BrowserWindow, powerMonitor, dialog } from "electron";
import { join } from "node:path";
import { RuntimeReviewService } from "../app/runtimeReview";
import { reviewContextContributor } from "../runtime/reviewTask";
import { exportManuscript } from "./exportManuscript";
import type { ExportManuscriptInput } from "../shared/export";
import { DocumentService } from "../app/documentService";
import { ProjectService } from "../app/projectService";
import { RuntimeStuckService } from "../app/runtimeStuck";
import { TagService } from "../app/tagService";
import { ProjectMemoryService } from "../app/projectMemory";
import { PreferenceService } from "../app/preferenceService";
import { StoryInfoService } from "../app/storyInfoService";
import { channels } from "../shared/channels";
import { SqliteStore } from "../storage/SqliteStore";
import { ModelRuntime } from "./modelRuntime";
import { ModelSettingsService } from "./modelSettingsService";
import { ModelSettingsStore } from "./modelSettingsStore";
import { modelEncryption } from "./modelEncryption";
import { createDevelopmentReasoningLog } from "./reasoningLog";
import { createProjectContextContributors, createProjectReadTools, createStoreProjectReader } from "../runtime/projectContext";
import { createMemoryTools } from "../runtime/memoryTools";
import { stuckSessionContextContributor } from "../runtime/stuckTasks";
import { MemoryService } from "../app/memory/MemoryService";
import { clearIpc, registerIpc } from "./ipc";
import { cleanExpiredRuntimeJournals, scheduleRuntimeJournalCleanup } from "./runtimeJournalCleanup";
import { createWindow } from "./window";
import { CruiseController, createMemoryMaintenanceCruiseTask, runMaintenance } from "../app/cruise";
import { GraphService } from "../app/graphService";
import { ReaderService } from "../app/reader";
import { createGraphTools } from "../runtime/graphTools";
import { graphKinds, type StoryTaskInput } from "../shared/story";
import { DeveloperLog } from "./developerLog";

let closeStore: (() => void) | null = null;
let stopRuntimeJournalCleanup: (() => void) | null = null;

app.whenReady().then(async () => {
  const store = new SqliteStore(join(app.getPath("userData"), "hobbes.sqlite"));
  closeStore = () => store.close();
  await cleanExpiredRuntimeJournals(store);
  stopRuntimeJournalCleanup = scheduleRuntimeJournalCleanup(store);
  const developerLog = app.isPackaged ? undefined : new DeveloperLog();
  const modelSettings = new ModelSettingsService(new ModelSettingsStore(
    join(app.getPath("userData"), "model-settings", "settings.json"),
    modelEncryption,
    join(app.getPath("userData"), "config.json")
  ), undefined, undefined, app.isPackaged ? undefined : createDevelopmentReasoningLog(
    join(app.getPath("userData"), "logs", "reasoning.ndjson"), (entry) => developerLog?.recordReasoning(entry)
  ));
  // OS key access may need user interaction; it must not delay the writing window.
  void modelSettings.initialize();
  const projectReader = createStoreProjectReader(store);
  const agentMemory = new MemoryService(store);
  const graphs = new GraphService(store.story);
  const reader = new ReaderService(store.story);
  const runtime = new ModelRuntime(() => modelSettings.provider(), {
    tools: [...createProjectReadTools(projectReader), ...createMemoryTools(agentMemory), ...createGraphTools(graphs), ...reader.tools],
    contextContributors: [...createProjectContextContributors(projectReader), stuckSessionContextContributor, reviewContextContributor, reader.context],
    executionJournal: store,
    contentReferenceStore: store,
    auditLog: store,
    traceSink: developerLog
  });
  const cruise = new CruiseController(
    store,
    [createMemoryMaintenanceCruiseTask(runtime, agentMemory, graphs)],
    undefined,
    undefined,
    (event) => developerLog?.recordCruise(event),
    (confirmedAt) => modelSettings.allowsCruise(confirmedAt)
  );
  modelSettings.subscribe(() => cruise.modelChanged());
  powerMonitor.on("suspend", () => cruise.setSystemAvailable(false));
  powerMonitor.on("lock-screen", () => cruise.setSystemAvailable(false));
  powerMonitor.on("resume", () => cruise.setSystemAvailable(true));
  powerMonitor.on("unlock-screen", () => cruise.setSystemAvailable(true));
  const services = {
    story: {
      get(projectId: string) {
        return {
          graphs: Object.fromEntries(graphKinds.flatMap(kind => {
            const graph = store.story.getGraph(projectId, kind);
            return graph ? [[kind, graph]] : [];
          })),
          settings: store.story.getGraphSettings(projectId),
          reader: reader.get(store.getProject(projectId))
        };
      },
      setGraphMaintenance: store.story.setGraphMaintenance.bind(store.story),
      async run(projectId: string, input: StoryTaskInput, signal: AbortSignal) {
        signal.throwIfAborted();
        if (store.hasProjectRecovery(projectId)) throw new Error("请先处理正文恢复。");
        const snapshot = store.getProject(projectId);
        if (input.target === "reader") {
          await reader.start(runtime.capture(), snapshot, input.mode === "restart", signal);
        } else {
          await runMaintenance(runtime, agentMemory, graphs, snapshot, input, signal);
        }
      }
    },
    review: new RuntimeReviewService(store, runtime, agentMemory),
    exportManuscript: async (input: ExportManuscriptInput) => {
      const project = store.getProject(input.projectId);
      const selected = input.documentIds ? new Set(input.documentIds) : null;
      if (project.documents.some((document) => (!selected || selected.has(document.id)) && store.getDocumentRecovery(document.id))) {
        throw new Error("请先处理要导出正文的恢复内容，再导出稿件。");
      }
      return exportManuscript(project, input, {
        defaultDirectory: app.getPath("documents"),
        protectedDirectories: [app.getPath("userData")],
        showSaveDialog: (options) => {
          const window = BrowserWindow.getFocusedWindow();
          return window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options);
        }
      });
    },
    project: new ProjectService(store),
    document: new DocumentService(store),
    stuck: new RuntimeStuckService(store, runtime, agentMemory),
    tag: new TagService(store),
    memory: new ProjectMemoryService(store),
    preferences: new PreferenceService(store),
    storyInfo: new StoryInfoService(store),
    cruise,
    developerLog,
    modelSettings,
    cruiseDisclosure: {
      provider: "unavailable",
      model: "unavailable",
      sentData: ["活动正文", "故事信息", "作者批注", "相关 Memory", "人物关系图和情节图"],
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
    registerIpc(window, services, (quit) => {
      closeAllowed = true;
      window.close();
      if (quit) app.quit();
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
