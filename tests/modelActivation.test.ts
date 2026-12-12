import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CruiseController } from "../src/app/cruise";
import { ModelSettingsService } from "../src/main/modelSettingsService";
import { ModelSettingsStore } from "../src/main/modelSettingsStore";
import { modelTestSchema, type ModelTestResult } from "../src/shared/modelSettings";
import { MemoryStore } from "../src/storage/MemoryStore";

const directories: string[] = [];
const draft = {
  provider: "openai" as const, model: "gpt-5.6-sol", baseURL: "https://relay.example/v1",
  customEndpointConfirmed: true, apiKey: "synthetic-activation-key"
};
const success = (): ModelTestResult => ({ ok: true, message: "synthetic success", checkedAt: new Date().toISOString(), checks: ["response", "tools"] });
const tick = () => vi.setSystemTime(Date.now() + 1_000);

class TestClock {
  private nextId = 0;
  readonly timers = new Map<number, () => void>();
  now = () => Date.now();
  setTimeout = (callback: () => void): ReturnType<typeof setTimeout> => {
    const id = ++this.nextId;
    this.timers.set(id, callback);
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  clearTimeout = (handle: ReturnType<typeof setTimeout>): void => { this.timers.delete(handle as unknown as number); };
}

async function setup(probe = vi.fn(async () => success())) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "hobbes-model-activation-")));
  directories.push(directory);
  const path = join(directory, "device", "settings.json");
  const encryption = {
    available: vi.fn(async () => true),
    encrypt: vi.fn(async (value: string) => Buffer.from(value.split("").reverse().join(""))),
    decrypt: vi.fn(async (value: Buffer) => value.toString().split("").reverse().join(""))
  };
  const device = new ModelSettingsStore(path, encryption);
  const network = vi.fn<typeof fetch>(async () => { throw new Error("No network is permitted in this integration test"); });
  const model = new ModelSettingsService(device, probe, network, undefined, network);
  await model.initialize();
  const projects = new MemoryStore();
  const projectId = projects.listProjects()[0].id;
  const clock = new TestClock();
  const cruise = new CruiseController(projects, [], undefined, clock, undefined, (confirmedAt) => model.allowsCruise(confirmedAt));
  model.subscribe(() => cruise.modelChanged());
  await cruise.activate(projectId);
  const detect = (requestId = "detect", overrides = {}) => model.test(modelTestSchema.parse({
    ...draft, expectedRevision: model.view().revision, requestId, confirmed: true, saveOnSuccess: true, ...overrides
  }));
  const confirm = () => model.updateCruise(model.disclosure().configurationRevision, () => cruise.updateSettings(projectId, "quiet", true));
  return { path, encryption, device, network, model, projects, projectId, clock, cruise, detect, confirm, probe };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-25T02:00:00Z"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("model activation through persistent settings and cruise admission", () => {
  it("detects and saves in one IPC-shaped request, then admits cruise before and after restart", async () => {
    const h = await setup();
    const result = await h.detect();
    expect(result).toMatchObject({ ok: true, settings: { revision: 1, status: "ready" } });
    expect(JSON.stringify(result)).not.toContain(draft.apiKey);
    expect(await readFile(h.path, "utf8")).not.toContain(draft.apiKey);
    tick();
    await h.confirm();
    expect(h.cruise.settings(h.projectId).mode).toBe("quiet");
    h.cruise.noteSuccessfulSave(h.projectId, "chapter-a");
    expect(h.clock.timers.size).toBe(1);

    const reopenedModel = new ModelSettingsService(new ModelSettingsStore(h.path, h.encryption));
    await reopenedModel.initialize();
    const reopenedCruise = new CruiseController(h.projects, [], undefined, new TestClock(), undefined, (at) => reopenedModel.allowsCruise(at));
    await reopenedCruise.activate(h.projectId);
    expect(reopenedModel.view().status).toBe("ready");
    expect(reopenedCruise.settings(h.projectId).mode).toBe("quiet");
    expect(h.network).not.toHaveBeenCalled();
  });

  it("preserves consent and a queued cruise when saving an unchanged ready model", async () => {
    const h = await setup();
    await h.detect();
    tick();
    await h.confirm();
    h.cruise.noteSuccessfulSave(h.projectId, "chapter-a");
    const confirmedAt = h.projects.getCruiseSettings(h.projectId).confirmedAt;
    tick();
    await h.model.save({ ...draft, apiKey: "", expectedRevision: 1 });
    expect(h.model.isReady()).toBe(true);
    expect(h.cruise.settings(h.projectId)).toMatchObject({ mode: "quiet", confirmedAt });
    expect(h.clock.timers.size).toBe(1);
  });

  it("requires new consent after a different model is successfully activated", async () => {
    const h = await setup();
    await h.detect();
    tick();
    await h.confirm();
    h.cruise.noteSuccessfulSave(h.projectId, "chapter-a");
    tick();
    await h.detect("new-model", { model: "gpt-6-astra" });
    expect(h.model.isReady()).toBe(true);
    expect(h.cruise.settings(h.projectId).mode).toBe("off");
    expect(h.clock.timers.size).toBe(0);
    tick();
    await h.confirm();
    expect(h.cruise.settings(h.projectId).mode).toBe("quiet");
    expect(h.clock.timers.size).toBe(1);
  });

  it("never enables cruise for a cancelled detection whose provider completes late", async () => {
    let finish!: (result: ModelTestResult) => void;
    const probe = vi.fn(() => new Promise<ModelTestResult>((resolve) => { finish = resolve; }));
    const h = await setup(probe);
    const pending = h.detect("late");
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    h.model.cancel("late");
    finish(success());
    expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining("取消") });
    expect(await h.device.load()).toBeNull();
    await expect(h.confirm()).rejects.toThrow("验证并保存");
    expect(h.cruise.settings(h.projectId).mode).toBe("off");
  });

  it("honors cancellation during real encrypted-store work before publication", async () => {
    const h = await setup();
    let finish!: (buffer: Buffer<ArrayBuffer>) => void;
    h.encryption.encrypt.mockImplementationOnce(() => new Promise<Buffer<ArrayBuffer>>((resolve) => { finish = resolve; }));
    const pending = h.detect("cancel-encryption");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    h.model.cancel("cancel-encryption");
    finish(Buffer.from(draft.apiKey.split("").reverse().join("")));
    expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining("取消") });
    expect(await h.device.load()).toBeNull();
    expect(h.model.view().status).toBe("unconfigured");
  });

  it("retains the previous usable model and cruise when encrypted persistence fails", async () => {
    const h = await setup();
    await h.detect();
    tick();
    await h.confirm();
    h.cruise.noteSuccessfulSave(h.projectId, "chapter-a");
    const before = h.model.view();
    h.encryption.encrypt.mockRejectedValueOnce(new Error("synthetic private storage failure"));
    const result = await h.detect("disk-failure", { model: "gpt-6-astra" });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("保存失败") });
    expect(JSON.stringify(result)).not.toContain("private storage");
    expect(h.model.view()).toEqual(before);
    expect(h.cruise.settings(h.projectId).mode).toBe("quiet");
    expect(h.clock.timers.size).toBe(1);
    expect((await h.device.load())?.model).toBe(draft.model);
  });

  it("admits a keyless relay and restores readiness without any keychain calls", async () => {
    const h = await setup();
    h.encryption.available.mockResolvedValue(false);
    expect(await h.detect("keyless", { apiKey: "", authentication: "none" })).toMatchObject({ ok: true, settings: { configured: false, status: "ready" } });
    tick();
    await h.confirm();
    const reopened = new ModelSettingsService(new ModelSettingsStore(h.path, h.encryption));
    await reopened.initialize();
    expect(reopened.isReady()).toBe(true);
    expect(reopened.allowsCruise(h.projects.getCruiseSettings(h.projectId).confirmedAt)).toBe(true);
    expect(h.encryption.available).not.toHaveBeenCalled();
    expect(h.encryption.encrypt).not.toHaveBeenCalled();
    expect(h.encryption.decrypt).not.toHaveBeenCalled();
  });

  it("rejects an external revision winner without falsely publishing a successful probe", async () => {
    let finish!: (result: ModelTestResult) => void;
    const probe = vi.fn(() => new Promise<ModelTestResult>((resolve) => { finish = resolve; }));
    const h = await setup(probe);
    const pending = h.detect("cas-loser");
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    const external = new ModelSettingsStore(h.path, h.encryption);
    await external.save({ ...draft, model: "gpt-6-astra", revision: 0 }, 0);
    finish(success());
    expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining("保存失败") });
    expect((await external.load())?.model).toBe("gpt-6-astra");
    expect(h.model.isReady()).toBe(false);
    await expect(h.confirm()).rejects.toThrow("验证并保存");
  });

  it("does not scan manuscript contents on successful saves while cruising is off", async () => {
    const h = await setup();
    const loadProject = vi.spyOn(h.projects, "getProject");
    for (let i = 0; i < 20; i++) h.cruise.noteSuccessfulSave(h.projectId, "chapter-a");
    expect(loadProject).not.toHaveBeenCalled();
    expect(h.encryption.decrypt).not.toHaveBeenCalled();
    expect(h.clock.timers.size).toBe(0);
  });
});
