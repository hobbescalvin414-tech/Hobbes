import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelSettingsStore } from "../src/main/modelSettingsStore";
import { ModelSettingsService } from "../src/main/modelSettingsService";
import { isOfficialModelEndpoint, modelEndpoint } from "../src/main/modelEndpoint";
import * as modelProviders from "../src/runtime/providers";
import { ModelSettingsStoreError } from "../src/main/modelSettingsStore";
import type { ModelTestResult } from "../src/shared/modelSettings";

const dirs: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.useRealTimers(); await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const draft = { provider: "deepseek" as const, baseURL: "https://api.deepseek.com", model: "deepseek-v4-pro", apiKey: "synthetic-private-key-123456" };
const passed = (): ModelTestResult => ({ ok: true, message: "ok", checkedAt: new Date().toISOString(), checks: ["synthetic"] });
async function setup(probe = vi.fn(async () => passed()), request = vi.fn<typeof fetch>(), relay = vi.fn<typeof fetch>()) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "hobbes-device-service-"))); dirs.push(dir);
  const path = join(dir, "device", "settings.json");
  const store = new ModelSettingsStore(path, {
    async available() { return true; },
    async encrypt(value) { return Buffer.from(value.split("").reverse().join("")); },
    async decrypt(value) { return value.toString().split("").reverse().join(""); }
  });
  const service = new ModelSettingsService(store, probe, request, undefined, relay);
  await service.initialize();
  return { service, store, path, probe, request, relay };
}
describe("device model settings service", () => {
  it("persists context mode across restarts without invalidating a verified connection", async () => {
    const { service, store, probe } = await setup();
    expect(service.view().contextMode).toBe("classic");
    const tested = await service.test({
      ...draft, contextMode: "folding", expectedRevision: 0, requestId: "fold", confirmed: true, saveOnSuccess: true
    });
    expect(tested.settings).toMatchObject({ status: "ready", contextMode: "folding" });
    const reopened = new ModelSettingsService(store, probe);
    await reopened.initialize();
    expect(reopened.contextMode).toBe("folding");
    expect(await reopened.save({ ...draft, apiKey: "", contextMode: "classic", expectedRevision: 1 }))
      .toMatchObject({ status: "ready", contextMode: "classic" });
    expect((await store.load())?.contextMode).toBe("classic");
    expect(probe).toHaveBeenCalledOnce();
  });

  it("does not let a late cancellation for an older request erase a newer successful proof", async () => {
    const { service } = await setup();
    await service.test({ ...draft, expectedRevision: 0, requestId: "old", confirmed: true });
    await service.test({ ...draft, expectedRevision: 0, requestId: "new", confirmed: true });
    service.cancel("old");
    expect((await service.save({ ...draft, expectedRevision: 0 })).status).toBe("ready");
  });

  it("distinguishes the total detection deadline from a user's cancellation without publishing configuration", async () => {
    const h = await setup();
    const service = new ModelSettingsService(h.store, async (_provider, signal) => new Promise<ModelTestResult>((resolve) => {
      signal.addEventListener("abort", () => resolve(passed()), { once: true });
    }));
    await service.initialize();
    vi.useFakeTimers();
    const pending = service.test({ ...draft, expectedRevision: 0, requestId: "deadline", confirmed: true, saveOnSuccess: true });
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining("超过五分钟") });
    expect(await h.store.load()).toBeNull();
    expect(service.isReady()).toBe(false);
  });
  it.each(["unknown", "missing", "declined"])("invalidates an earlier draft proof after a %s detection attempt", async (failure) => {
    const { service } = await setup();
    expect((await service.test({ ...draft, expectedRevision: 0, requestId: "passed", confirmed: true })).ok).toBe(true);
    const invalid = { ...draft, expectedRevision: 0, requestId: "invalid", confirmed: true as const,
      ...(failure === "unknown" ? { model: "unlisted" } : failure === "missing" ? { apiKey: "" } : {}) };
    // Runtime guard must remain safe even if a caller bypasses the IPC literal schema.
    if (failure === "declined") Object.assign(invalid, { confirmed: false });
    expect((await service.test(invalid)).ok).toBe(false);
    expect((await service.save({ ...draft, expectedRevision: 0 })).status).toBe("unverified");
  });

  it("normalizes thrown probe failures and leaves the previous ready configuration usable", async () => {
    const probe = vi.fn(async () => passed());
    const { service } = await setup(probe);
    await service.test({ ...draft, expectedRevision: 0, requestId: "first", confirmed: true, saveOnSuccess: true });
    const before = service.view();
    probe.mockRejectedValueOnce(new Error("secret-raw-key /private/path https://sensitive.example"));
    const result = await service.test({ ...draft, model: "deepseek-flash", expectedRevision: 1, requestId: "throw", confirmed: true, saveOnSuccess: true });
    expect(result).toMatchObject({ ok: false, checks: [] });
    expect(JSON.stringify(result)).not.toMatch(/secret-raw-key|private\/path|sensitive/);
    expect(service.view()).toEqual(before);
    expect(service.isReady()).toBe(true);
  });

  it("normalizes provider construction failures without starting a probe", async () => {
    const { service, probe } = await setup();
    vi.spyOn(modelProviders, "createModelProvider").mockImplementationOnce(() => { throw new Error("raw key in constructor"); });
    const result = await service.test({ ...draft, expectedRevision: 0, requestId: "constructor", confirmed: true, saveOnSuccess: true });
    expect(result).toMatchObject({ ok: false, checks: [] });
    expect(JSON.stringify(result)).not.toContain("raw key");
    expect(probe).not.toHaveBeenCalled();
    expect(service.view().status).toBe("unconfigured");
  });

  it("commits a successful quick test once and returns a sanitized persisted settings view", async () => {
    const { service, store } = await setup();
    const write = vi.spyOn(store, "save");
    const result = await service.test({ ...draft, expectedRevision: 0, requestId: "quick", confirmed: true, saveOnSuccess: true });
    expect(result).toMatchObject({ ok: true, settings: { revision: 1, status: "ready" } });
    expect(write).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain(draft.apiKey);
    const reopened = new ModelSettingsService(store);
    await reopened.initialize();
    expect(reopened.view()).toEqual(result.settings);
  });

  it("does not write a late quick-test result over a concurrently saved configuration", async () => {
    let finish!: (value: ModelTestResult) => void;
    const probe = vi.fn(() => new Promise<ModelTestResult>((resolve) => { finish = resolve; }));
    const { service, store } = await setup(probe);
    const write = vi.spyOn(store, "save");
    const pending = service.test({ ...draft, expectedRevision: 0, requestId: "quick-late", confirmed: true, saveOnSuccess: true });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    await service.save({ ...draft, model: "deepseek-flash", expectedRevision: 0 });
    finish(passed());
    expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining("已改变") });
    expect(write).toHaveBeenCalledOnce();
    expect(service.view()).toMatchObject({ revision: 1, model: "deepseek-flash", status: "unverified" });
  });

  it("keeps a ready configuration intact when quick-test saving fails", async () => {
    const { service, store } = await setup();
    await service.test({ ...draft, expectedRevision: 0, requestId: "ready", confirmed: true, saveOnSuccess: true });
    const before = service.view();
    vi.spyOn(store, "save").mockRejectedValueOnce(new Error("raw private filesystem information"));
    const result = await service.test({ ...draft, model: "deepseek-flash", expectedRevision: 1, requestId: "failed-save", confirmed: true, saveOnSuccess: true });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("保存失败") });
    expect(JSON.stringify(result)).not.toContain("raw private");
    expect(service.view()).toEqual(before);
  });

  it("cancels quick-test publication while an asynchronous store step is pending", async () => {
    const { service, store } = await setup();
    let release!: () => void;
    const save = store.save.bind(store);
    vi.spyOn(store, "save").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { release = resolve; });
      if (args[2]?.signal?.aborted) throw new ModelSettingsStoreError("cancelled");
      return save(...args);
    });
    const pending = service.test({ ...draft, expectedRevision: 0, requestId: "cancel-save", confirmed: true, saveOnSuccess: true });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    service.cancel("cancel-save");
    release();
    expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining("已取消") });
    expect(await store.load()).toBeNull();
    expect(service.view().status).toBe("unconfigured");
  });

  it("reports committed quick-test settings when cancellation arrives after publication", async () => {
    const { service, store } = await setup();
    const save = store.save.bind(store);
    vi.spyOn(store, "save").mockImplementationOnce(async (...args) => {
      const result = await save(...args);
      service.cancel("cancel-after");
      return result;
    });
    const result = await service.test({ ...draft, expectedRevision: 0, requestId: "cancel-after", confirmed: true, saveOnSuccess: true });
    expect(result).toMatchObject({ ok: true, settings: { revision: 1, status: "ready" } });
    expect(service.view()).toEqual(result.settings);
    expect((await store.load())?.revision).toBe(1);
  });

  it("retains valid cruise consent when saving an unchanged ready configuration", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-25T01:00:00Z"));
    const { service } = await setup();
    await service.test({ ...draft, expectedRevision: 0, requestId: "ready", confirmed: true });
    await service.save({ ...draft, expectedRevision: 0 });
    vi.setSystemTime(new Date("2026-09-25T01:01:00Z"));
    const confirmedAt = new Date().toISOString();
    expect(service.allowsCruise(confirmedAt)).toBe(true);
    vi.setSystemTime(new Date("2026-09-25T01:02:00Z"));
    await service.save({ ...draft, apiKey: "", expectedRevision: 1 });
    expect(service.isReady()).toBe(true);
    expect(service.allowsCruise(confirmedAt)).toBe(true);
    await service.save({ ...draft, model: "deepseek-flash", expectedRevision: 2 });
    expect(service.allowsCruise(confirmedAt)).toBe(false);
  });
  it("persists an explicitly unauthenticated relay without requiring keychain access, but never downgrades official auth", async () => {
    const { service, store, request, relay } = await setup();
    const config = { ...draft, provider: "openai" as const, model: "gpt-5.6-sol", baseURL: "https://relay.example/v1", apiKey: "", authentication: "none" as const, customEndpointConfirmed: true };
    await service.test({ ...config, expectedRevision: 0, requestId: "gateway", confirmed: true });
    expect((await service.save({ ...config, expectedRevision: 0 })).status).toBe("ready");
    expect(await store.load()).toMatchObject({ apiKey: "", authentication: "none" });
    const reopened = new ModelSettingsService(store, undefined, request, undefined, relay);
    await reopened.initialize();
    expect(reopened.isReady()).toBe(true);
    expect(reopened.view()).toMatchObject({ authentication: "none", configured: false, status: "ready" });
    const invalid = await reopened.test({ ...config, baseURL: "https://api.openai.com/v1", expectedRevision: 1, requestId: "official", confirmed: true });
    expect(invalid).toMatchObject({ ok: false, message: expect.stringContaining("官方服务需要 API key") });
    await reopened.save({ ...config, authentication: "api-key", apiKey: "replacement", expectedRevision: 1 });
    expect(reopened.isReady()).toBe(false);
  });
  it("reports missing credentials and unknown models as explicit safe detection results", async () => {
    const { service, probe } = await setup();
    const missing = await service.test({ ...draft, apiKey: "", expectedRevision: 0, requestId: "missing", confirmed: true });
    expect(missing).toMatchObject({ ok: false, message: expect.stringContaining("API key"), checks: [] });
    const unknown = await service.test({ ...draft, model: "unlisted", expectedRevision: 0, requestId: "unknown", confirmed: true });
    expect(unknown).toMatchObject({ ok: false, message: expect.stringContaining("尚未适配") });
    expect(probe).not.toHaveBeenCalled();
  });

  it("allows Sol through the maintained profile gate before invoking the synthetic probe", async () => {
    const { service, probe } = await setup();
    const config = { ...draft, provider: "openai" as const, model: "gpt-5.6-sol", baseURL: "https://relay.example/v1", customEndpointConfirmed: true };
    const result = await service.test({ ...config, expectedRevision: 0, requestId: "sol", confirmed: true });
    expect(result.ok).toBe(true);
    expect(probe).toHaveBeenCalledOnce();
    expect(service.view().providers.find((item) => item.id === "openai")?.models).toContainEqual(expect.objectContaining({ id: "gpt-5.6-sol", supported: true }));
  });
  it("separates synthetic detection, explicit activation and restart without exposing the saved key", async () => {
    const { service, store, path } = await setup();
    expect(service.view().status).toBe("unconfigured");
    const saved = await service.save({ ...draft, expectedRevision: 0 });
    expect(saved).toMatchObject({ revision: 1, status: "unverified", keyHint: "••••3456" });
    expect(JSON.stringify(saved)).not.toContain(draft.apiKey);
    expect(await readFile(path, "utf8")).not.toContain(draft.apiKey);
    await service.test({ ...draft, apiKey: "", expectedRevision: 1, requestId: "test", confirmed: true });
    expect(service.view()).toMatchObject({ revision: 1, status: "unverified" });
    const ready = await service.save({ ...draft, apiKey: "", expectedRevision: 1 });
    expect(ready.status).toBe("ready");
    expect(service.provider().id).toBe("deepseek");
    const reopened = new ModelSettingsService(store);
    await reopened.initialize();
    expect(reopened.view().status).toBe("ready");
    expect(JSON.stringify(reopened.view())).not.toContain(draft.apiKey);
  });

  it("does not inherit an older target's cruise consent from the time a draft was probed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-24T10:00:00Z"));
    const { service } = await setup();
    await service.test({ ...draft, expectedRevision: 0, requestId: "draft", confirmed: true });
    vi.setSystemTime(new Date("2026-09-24T10:01:00Z"));
    const consentForOldTarget = new Date().toISOString();
    vi.setSystemTime(new Date("2026-09-24T10:02:00Z"));
    await service.save({ ...draft, expectedRevision: 0 });
    expect(service.isReady()).toBe(true);
    expect(service.allowsCruise(consentForOldTarget)).toBe(false);
    expect(service.allowsCruise(new Date().toISOString())).toBe(false);
    vi.setSystemTime(new Date("2026-09-24T10:03:00Z"));
    expect(service.allowsCruise(new Date().toISOString())).toBe(true);
  });

  it("rejects stale saves and late probe results instead of activating a changed configuration", async () => {
    let finish!: (value: ModelTestResult) => void;
    const probe = vi.fn(() => new Promise<ModelTestResult>((resolve) => { finish = resolve; }));
    const { service } = await setup(probe);
    await service.save({ ...draft, expectedRevision: 0 });
    const pending = service.test({ ...draft, expectedRevision: 1, requestId: "late", confirmed: true });
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    await service.save({ ...draft, model: "deepseek-flash", expectedRevision: 1 });
    finish(passed());
    expect((await pending).ok).toBe(false);
    expect(service.view()).toMatchObject({ model: "deepseek-flash", status: "unverified" });
    await expect(service.save({ ...draft, expectedRevision: 1 })).rejects.toThrow("已改变");
  });

  it("serializes cruise confirmation with model publication and rejects consent for an older displayed model", async () => {
    const { service, store } = await setup();
    await service.test({ ...draft, expectedRevision: 0, requestId: "ready", confirmed: true });
    await service.save({ ...draft, expectedRevision: 0 });
    const shownRevision = service.disclosure().configurationRevision;
    let release!: () => void;
    const save = store.save.bind(store);
    vi.spyOn(store, "save").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return save(...args);
    });
    const saving = service.save({ ...draft, expectedRevision: 1 });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const consent = vi.fn(async () => "accepted");
    const confirming = service.updateCruise(shownRevision, consent);
    const rejected = expect(confirming).rejects.toThrow("已改变");
    expect(consent).not.toHaveBeenCalled();
    release();
    await saving;
    await rejected;
    expect(consent).not.toHaveBeenCalled();
    await expect(service.updateCruise(service.view().revision, consent)).resolves.toBe("accepted");
  });

  it("cancels probes and deletes keys without reviving verification", async () => {
    let finish!: (value: ModelTestResult) => void;
    const probe = vi.fn(() => new Promise<ModelTestResult>((resolve) => { finish = resolve; }));
    const { service, store } = await setup(probe);
    await service.save({ ...draft, expectedRevision: 0 });
    const pending = service.test({ ...draft, expectedRevision: 1, requestId: "cancel", confirmed: true });
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    await service.deleteKey(1);
    finish(passed());
    expect((await pending).ok).toBe(false);
    expect(service.view()).toMatchObject({ configured: false, status: "unconfigured" });
    expect(() => service.provider()).toThrow();
    expect((await store.load())?.apiKey).toBe("");
  });

  it("never sends a saved key to another provider or an unconfirmed endpoint", async () => {
    const { service, request } = await setup();
    await service.save({ ...draft, expectedRevision: 0 });
    await expect(service.save({ ...draft, provider: "openai", baseURL: "https://api.openai.com/v1", model: "gpt-5.6-terra", apiKey: "", expectedRevision: 1 })).rejects.toThrow("API key");
    for (const baseURL of ["file:///tmp/key", "http://127.0.0.1/v1", "https://evil.example/v1", "https://api.deepseek.com@evil.example", "https://api.deepseek.com/?key=secret"]) {
      await expect(service.listModels({ ...draft, baseURL })).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("preserves known recommendations when model discovery fails, without relaying raw errors", async () => {
    const { service } = await setup(undefined, vi.fn(async () => { throw new Error(draft.apiKey); }));
    const result = await service.listModels(draft);
    expect(result.models.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain(draft.apiKey);
    expect(service.isReady()).toBe(false);
  });

  it("keeps unknown models saved but never admits them based on a text response", async () => {
    const { service, probe } = await setup();
    await service.save({ ...draft, model: "unknown", expectedRevision: 0 });
    await expect(service.test({ ...draft, model: "unknown", expectedRevision: 1, requestId: "unknown", confirmed: true })).resolves.toMatchObject({ ok: false, message: expect.stringContaining("尚未适配") });
    expect(probe).not.toHaveBeenCalled();
    expect(() => service.provider()).toThrow();
  });
  it("invalidates verification when replacing a key and distinguishes official regional URLs", async () => {
    const { service } = await setup();
    await service.test({ ...draft, expectedRevision: 0, requestId: "ready", confirmed: true });
    await service.save({ ...draft, expectedRevision: 0 });
    expect(service.isReady()).toBe(true);
    await service.save({ ...draft, apiKey: "replacement-test-key", expectedRevision: 1 });
    expect(service.isReady()).toBe(false);
    expect(modelEndpoint("qwen", "https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/")).toContain("workspace.cn-beijing");
    expect(isOfficialModelEndpoint("qwen", "https://workspace.cn-beijing.maas.aliyuncs.com.evil.test/compatible-mode/v1")).toBe(false);
  });

  it("uses the confirmed relay for discovery, probes and tasks, without reusing another endpoint's key", async () => {
    const relay = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ data: [{ id: "deepseek-v4-pro" }] })));
    const { service, request, store } = await setup(undefined, undefined, relay);
    await service.save({ ...draft, expectedRevision: 0 });
    const custom = { ...draft, baseURL: "https://relay.example:8443/ai/v1", apiKey: "relay-synthetic-key", customEndpointConfirmed: true };
    await expect(service.save({ ...custom, apiKey: "", expectedRevision: 1 })).rejects.toThrow("API key");
    await service.listModels(custom);
    expect(relay.mock.calls[0][0]).toBe("https://relay.example:8443/ai/v1/models");
    expect(request).not.toHaveBeenCalled();
    await service.test({ ...custom, expectedRevision: 1, requestId: "relay", confirmed: true });
    expect(service.isReady()).toBe(false);
    await service.save({ ...custom, expectedRevision: 1 });
    expect(service.isReady()).toBe(true);
    expect((await store.load())?.customEndpointConfirmed).toBe(true);
    expect(service.disclosure().baseURL).toBe(custom.baseURL);
    const reopened = new ModelSettingsService(store, undefined, request, undefined, relay);
    await reopened.initialize();
    expect(reopened.isReady()).toBe(true);
    // Saving an unchanged target retains its explicit trust and saved key.
    await reopened.save({ ...custom, apiKey: "", customEndpointConfirmed: false, expectedRevision: 2 });
    expect(reopened.isReady()).toBe(true);
    await expect(reopened.listModels({ ...custom, baseURL: "https://another-relay.example/v1", apiKey: "", customEndpointConfirmed: false })).rejects.toThrow("确认");
  });
});
