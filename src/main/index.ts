import { app, BrowserWindow, powerMonitor, dialog, shell } from "electron";
import { join } from "node:path";
import { Chat } from "../app/chat";
import { Library } from "../app/library";
import { CharacterReports } from "../app/characterReports";
import { characterContext } from "../runtime/characterTasks";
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
import { AuthorProfiles } from "../app/authorProfiles";
import { SemanticReview } from "../app/semanticReview";
import { WritingHistory } from "../storage/writingHistory";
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
import type { StoryData, StoryTaskInput } from "../shared/story";
import { DeveloperLog } from "./developerLog";

// Use grayscale antialiasing so text doesn't depend on the monitor's subpixel layout.
if (process.platform === "win32") app.commandLine.appendSwitch("disable-lcd-text");

let closeStore: (() => void) | null = null;
let stopRuntimeJournalCleanup: (() => void) | null = null;

app.whenReady().then(async () => {
  const store = new SqliteStore(join(app.getPath("userData"), "hobbes.sqlite"));
  const developerLog = new DeveloperLog(join(app.getPath("userData"), "logs", "work.sqlite"), !app.isPackaged);
  closeStore = () => { developerLog.close(); store.close(); };
  await cleanExpiredRuntimeJournals(store);
  stopRuntimeJournalCleanup = scheduleRuntimeJournalCleanup(store);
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
  const graphs = new GraphService(store.story, store);
  const reader = new ReaderService(store.story);
  const writingHistory = new WritingHistory(store.db);
  const profiles = new AuthorProfiles(store, writingHistory);
  const runtime = new ModelRuntime(() => modelSettings.provider(), {
    get contextMode() { return modelSettings.contextMode; },
    tools: [...createProjectReadTools(projectReader), ...createMemoryTools(agentMemory), ...createGraphTools(graphs), ...reader.tools],
    contextContributors: [...createProjectContextContributors(projectReader), stuckSessionContextContributor, reviewContextContributor, reader.context, characterContext],
    executionJournal: store,
    contentReferenceStore: store,
    auditLog: store,
    traceSink: developerLog
  }, profiles);
  const library = new Library(store.db, modelSettings.embedding(), (project,kind,summary,detail,level) =>
    developerLog.activity(project,kind,summary,detail,level,"retrieval"));
  modelSettings.subscribe(()=>library.setEmbedding(modelSettings.embedding()));
  const semantic = new SemanticReview(store.db,library,runtime,agentMemory);
  const preferProfile = new Set<string>();
  const cruise = new CruiseController(
    store,
    [createMemoryMaintenanceCruiseTask(runtime, agentMemory, graphs, semantic)],
    undefined,
    undefined,
    (event) => developerLog?.recordCruise(event),
    (confirmedAt) => modelSettings.allowsCruise(confirmedAt),
    async (data,signal) => {
      const id = data.project.id;
      const first = preferProfile.delete(id);
      if (first && await profiles.observe(runtime,data,signal)) return true;
      signal.throwIfAborted();
      try {
        if (await semantic.run(data,signal)) { preferProfile.add(id); return true; }
      } catch (error) {
        preferProfile.add(id);
        throw error;
      }
      return !first && profiles.observe(runtime,data,signal);
    },
    id=>semantic.hasPending(id)
  );
  modelSettings.subscribe(() => cruise.modelChanged());
  powerMonitor.on("suspend", () => cruise.setSystemBlock("suspended", true));
  powerMonitor.on("lock-screen", () => cruise.setSystemBlock("locked", true));
  powerMonitor.on("resume", () => cruise.setSystemBlock("suspended", false));
  powerMonitor.on("unlock-screen", () => cruise.setSystemBlock("locked", false));
  let lastExport: string | undefined;
  const services = {
    chat:new Chat(store,writingHistory,profiles,library,()=>modelSettings.provider(),cruise,developerLog),
    library,
    writingHistory, profiles,
    story: {
      get(projectId: string, section: StoryData["section"]): StoryData {
        if (section === "tools") return { section, settings: store.story.getGraphSettings(projectId) };
        if (section === "reader") return { section, reader: reader.getWithVersions(store.getProject(projectId)) };
        return { section, graph: store.story.getGraph(projectId, section) };
      },
      setGraphMaintenance: graphs.setGraphMaintenance.bind(graphs),
      async run(projectId: string, input: StoryTaskInput, signal: AbortSignal) {
        signal.throwIfAborted();
        if (store.recoveryDocumentIds(projectId).length) throw new Error("请先处理正文恢复。");
        const snapshot = store.getProject(projectId);
        if (input.target === "reader") {
          await reader.start(runtime.capture(), snapshot, input.mode === "restart", signal);
        } else {
          await runMaintenance(runtime, agentMemory, graphs, snapshot, input, signal);
        }
      }
    },
    characters: new CharacterReports(store, () => runtime.capture()),
    review: new RuntimeReviewService(store, runtime, agentMemory, library),
    revealExport() {
      if (lastExport) shell.showItemInFolder(lastExport);
    },
    exportManuscript: async (input: ExportManuscriptInput) => {
      const project = store.getProject(input.projectId);
      const selected = input.documentIds ? new Set(input.documentIds) : null;
      if (store.recoveryDocumentIds(input.projectId).some((id) => !selected || selected.has(id))) {
        throw new Error("请先恢复正文。");
      }
      return exportManuscript(project, input, {
        defaultDirectory: app.getPath("documents"),
        protectedDirectories: [app.getPath("userData")],
        onSaved: (destination) => { lastExport = destination; },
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
    cruiseDisclosure: { model: "Hobbes", baseURL: "" }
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
