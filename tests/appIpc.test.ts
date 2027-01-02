import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeveloperLog } from "../src/main/developerLog";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { registerIpc } from "../src/main/ipc";
import { channels } from "../src/shared/channels";
import { MemoryStore } from "../src/storage/MemoryStore";
import { DocumentService } from "../src/app/documentService";
import { ProjectService } from "../src/app/projectService";
import { CruiseController } from "../src/app/cruise";

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, value: unknown) => unknown>());
const chooseExport = vi.hoisted(()=>vi.fn());
vi.mock("electron", () => ({ dialog:{showSaveDialog:chooseExport}, ipcMain: { handle: (name: string, handler: (event: IpcMainInvokeEvent, value: unknown) => unknown) => handlers.set(name, handler) } }));
const frame = {};
const sender = { sender: { id: 1, mainFrame: frame }, senderFrame: frame } as IpcMainInvokeEvent;
const invoke = (channel: string, value?: unknown) => handlers.get(channel)!(sender, value);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => { resolve = yes; });
  return { promise, resolve };
}
function setup(developerLog?: DeveloperLog) {
  const store = new MemoryStore();
  const project = store.openProject();
  const cruise = new CruiseController(store, []);
  const stuck = {
    start: vi.fn(async (_input: unknown, signal?: AbortSignal) => {
      if (signal?.aborted) throw new Error("Stuck cancelled");
      return { sessionId: "session", recognition: "recognition", question: "question" };
    }),
    reply: vi.fn(), save: vi.fn(), discard: vi.fn(), discardAll: vi.fn()
  };
  const close = vi.fn();
  const window = { webContents: { id: 1, isDestroyed: () => false, send: vi.fn() }, once: vi.fn() } as unknown as BrowserWindow;
  registerIpc(window, {
    developerLog,
    project: new ProjectService(store), document: new DocumentService(store), cruise, stuck, tag: { delete: vi.fn() },
    review: { flushReports: vi.fn() }
  } as unknown as Parameters<typeof registerIpc>[1], close);
  return { store, project, cruise, stuck, close };
}
const startInput = (documentId: string) => ({ documentId, requestId: "request", sessionId: "session", difficulty: "卡住了", from: 1, to: 2, quote: "字" });
beforeEach(() => { handlers.clear(); vi.restoreAllMocks(); });

describe("manuscript and Stuck IPC failure isolation", () => {
  it.each(["cancel", "discard", "switch", "close", "delete"])("registers cancellation before cruise preemption: %s", async (action) => {
    const h = setup();
    const gate = deferred();
    vi.spyOn(h.cruise, "beginInteractive").mockReturnValueOnce(gate.promise);
    const end = vi.spyOn(h.cruise, "endInteractive");
    const pending = Promise.resolve(invoke(channels.startStuck, startInput(h.project.documents[0].id)));
    const outcome = pending.then(() => "started", () => "cancelled");
    let transition: unknown;
    if (action === "cancel") invoke(channels.cancelStuck, { requestId: "request" });
    if (action === "discard") invoke(channels.discardStuck, { sessionId: "session" });
    if (action === "switch") {
      const next = h.store.createProject({ template: "single", projectTitle: "Next" });
      transition = invoke(channels.openProject, { projectId: next.project.id });
    }
    if (action === "delete") transition = invoke(channels.deleteTag, { projectId: h.project.project.id, id: "tag" });
    if (action === "close") transition = invoke(channels.closeReady, { quit: true });
    gate.resolve();
    expect(await outcome).toBe("cancelled");
    await transition;
    expect(h.stuck.start).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledExactlyOnceWith(h.project.project.id);
  });

  it("releases a waiting Stuck session after deleting a tag", async () => {
    const h = setup();
    const projectId = h.project.project.id;
    await invoke(channels.startStuck, startInput(h.project.documents[0].id));
    await invoke(channels.deleteTag, { projectId, id: "tag" });
    expect(h.stuck.discardAll).toHaveBeenCalledOnce();
    await h.cruise.beginInteractive(projectId);
    h.cruise.endInteractive(projectId);
  });

  it("keeps committed manuscript saves successful when cruise status storage fails", async () => {
    const h = setup();
    await h.cruise.activate(h.project.project.id);
    await h.cruise.updateSettings(h.project.project.id, "quiet", true);
    vi.spyOn(h.store, "saveCruiseState").mockImplementation(() => { throw new Error("cruise unavailable"); });
    const document = h.project.documents[0];
    const content = { schemaVersion: 1, value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "新稿件" }] }] } };
    const result = invoke(channels.saveDocument, { id: document.id, expectedRevision: document.revision, content });
    expect(result).toMatchObject({ status: "saved", document: { content } });
    expect(h.store.getDocument(document.id)?.content).toEqual(content);
    await h.cruise.deactivate(h.project.project.id);
  });

  it("opens a manuscript when optional cruise initialization fails", async () => {
    const h = setup();
    vi.spyOn(h.store, "saveCruiseState").mockImplementation(() => { throw new Error("cruise unavailable"); });
    await expect(invoke(channels.openProject, { projectId: h.project.project.id })).resolves.toMatchObject({ project: h.project.project });
  });
});

it("exports all filtered pages only for the active project, without logging its own reads",async()=>{
  const dir = mkdtempSync(join(tmpdir(),"hobbes-log-export-"));
  const log = new DeveloperLog(":memory:",false);
  try {
    const {project,store} = setup(log);
    const projectId = project.project.id;
    store.getLastOpenedProjectId = ()=>projectId;
    const filePath = join(dir,"filtered.jsonl");
    chooseExport.mockResolvedValueOnce({filePath,canceled:false});
    for(let i=0;i<1200;i++) log.activity(projectId,"sample",i%10===0?"target":"skip",{i});
    log.activity("other","sample","target",{});
    await expect(invoke(channels.getDeveloperLog,{projectId:"other"})).rejects.toThrow("项目已切换");
    await expect(invoke(channels.getDeveloperLog,{})).resolves.toEqual({available:true,events:[]});
    let checks = 0;
    store.getLastOpenedProjectId = ()=>++checks > 3 ? "other" : projectId;
    await expect(invoke(channels.exportDeveloperLog,{projectId,search:"target"})).rejects.toThrow("项目已切换");
    expect(existsSync(filePath)).toBe(false);
    store.getLastOpenedProjectId = ()=>projectId;
    chooseExport.mockResolvedValueOnce({filePath,canceled:false});
    expect(await invoke(channels.exportDeveloperLog,{projectId,search:"target"})).toBe(120);
    const rows = readFileSync(filePath,"utf8").trim().split("\n").map(line=>JSON.parse(line));
    expect(rows.map(row=>row.detail.i)).toEqual(Array.from({length:120},(_,i)=>1190-i*10));
    expect((await log.page(projectId,{source:"activity"})).events[0].detail).toMatchObject({i:1199});
  } finally {
    log.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
