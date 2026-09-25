import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelSettingsStore } from "../src/main/modelSettingsStore";
import { ModelSettingsService } from "../src/main/modelSettingsService";
import { registerModelSettingsIpc } from "../src/main/modelSettingsIpc";
import { ModelSettingsDraft } from "../src/renderer/src/settings/ModelSettingsDraft";
import type { ModelSettingsApi, ModelTestResult } from "../src/shared/modelSettings";
import { channels } from "../src/shared/channels";

const electron = vi.hoisted(() => {
  const frame = {};
  const sender = { id: 17, mainFrame: frame };
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  return { frame, sender, handlers, api: undefined as ModelSettingsApi | undefined };
});
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => electron.handlers.set(channel, handler) },
  ipcRenderer: {
    invoke: async (channel: string, input: unknown) => structuredClone(await electron.handlers.get(channel)!({ sender: electron.sender, senderFrame: electron.frame }, structuredClone(input))),
    on: vi.fn(), removeListener: vi.fn()
  },
  contextBridge: { exposeInMainWorld: (_name: string, api: ModelSettingsApi) => { electron.api = api; } }
}));

const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  electron.handlers.clear();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
async function setup(probe: () => Promise<ModelTestResult>) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "hobbes-settings-ipc-")));
  directories.push(directory);
  const store = new ModelSettingsStore(join(directory, "device", "settings.json"), {
    async available() { return true; },
    async encrypt(value) { return Buffer.from(value.split("").reverse().join("")); },
    async decrypt(value) { return value.toString().split("").reverse().join(""); }
  });
  const service = new ModelSettingsService(store, probe);
  const window = { webContents: { ...electron.sender, once: vi.fn() } } as unknown as BrowserWindow;
  registerModelSettingsIpc(window, service);
  await import("../src/preload/index");
  const draft = new ModelSettingsDraft(electron.api!, () => "ui-ipc-probe");
  await draft.load();
  draft.selectProvider("openai");
  draft.edit({ model: "gpt-5.6-sol", baseURL: "https://relay.example/v1", apiKey: "synthetic-ui-secret", authentication: "api-key", customEndpointConfirmed: true });
  draft.confirm(true);
  return { draft, service, store, window };
}

describe("settings UI controller through real preload, IPC, service and persistence", () => {
  it("publishes one authoritative ready result, supports cruise admission, and survives closing/reopening/restart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-25T02:00:00Z"));
    const h = await setup(async () => ({ ok: true, message: "synthetic pass", checkedAt: new Date().toISOString(), checks: ["synthetic"] }));
    expect(await h.draft.testAndSave()).toBe(true);
    expect(h.draft.snapshot().saved).toMatchObject({ status: "ready", revision: 1 });
    expect(JSON.stringify(h.draft.snapshot())).not.toContain("synthetic-ui-secret");
    expect((await h.store.load())?.verification).toBeDefined();
    h.draft.dispose();
    const reopened = new ModelSettingsDraft(electron.api!);
    await reopened.load();
    expect(reopened.snapshot().saved?.status).toBe("ready");
    expect(await reopened.save()).toBe(true);
    expect(reopened.snapshot().saved?.status).toBe("ready");
    const restarted = new ModelSettingsService(h.store);
    await restarted.initialize();
    expect(restarted.view().status).toBe("ready");
    vi.setSystemTime(new Date("2026-09-25T02:00:01Z"));
    await expect(restarted.updateCruise(restarted.view().revision, async () => "admitted")).resolves.toBe("admitted");
    expect(restarted.allowsCruise(new Date().toISOString())).toBe(true);
  });

  it("never shows a failed probe as ready and preserves the entered draft", async () => {
    const h = await setup(async () => ({ ok: false, message: "模型服务暂不可用", checkedAt: new Date().toISOString(), checks: [] }));
    expect(await h.draft.testAndSave()).toBe(false);
    expect(h.draft.snapshot().test).toMatchObject({ ok: false, message: "模型服务暂不可用" });
    expect(h.draft.snapshot().draft?.apiKey).toBe("synthetic-ui-secret");
    expect(await h.store.load()).toBeNull();
    expect(h.service.isReady()).toBe(false);
  });

  it("rejects untrusted IPC senders and extra fields before calling the probe", async () => {
    const probe = vi.fn(async () => ({ ok: true, message: "pass", checkedAt: new Date().toISOString(), checks: [] }));
    await setup(probe);
    const handler = electron.handlers.get(channels.testModelSettings)!;
    expect(() => handler({ sender: { id: 18 }, senderFrame: electron.frame }, {})).toThrow("sender");
    expect(() => handler({ sender: electron.sender, senderFrame: electron.frame }, { arbitraryNetworkAccess: true })).toThrow("参数无效");
    expect(probe).not.toHaveBeenCalled();
  });
});
