import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ModelSettingsApi, ModelSettingsView, ModelTestResult, ModelListResult } from "../src/shared/modelSettings";
import { ModelSettingsDraft } from "../src/renderer/src/settings/ModelSettingsDraft";
import { ModelSettingsForm } from "../src/renderer/src/settings/ModelSettingsPanel";

const view = (revision = 1): ModelSettingsView => ({
  revision, provider: "deepseek", model: "deepseek-v4-pro", baseURL: "https://api.deepseek.com", configured: true,
  keyHint: "••••1234", status: "unverified",
  providers: [
    { id: "deepseek", label: "DeepSeek", baseURL: "https://api.deepseek.com", models: [{ id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", supported: true }] },
    { id: "openai", label: "OpenAI", baseURL: "https://api.openai.com/v1", models: [{ id: "openai-test-model", label: "OpenAI Test Model", supported: true }] }
  ]
});
const success: ModelTestResult = { ok: true, message: "合成测试通过", checks: ["工具调用与续轮"], checkedAt: "2026-09-24T00:00:00Z" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function api(): ModelSettingsApi {
  return {
    getModelSettings: vi.fn(async () => view()),
    saveModelSettings: vi.fn(async () => view(2)),
    deleteModelKey: vi.fn(async () => ({ ...view(2), configured: false, keyHint: "", status: "unconfigured" as const })),
    listModels: vi.fn(async () => ({ models: [] })),
    testModelSettings: vi.fn(async () => success),
    cancelModelTest: vi.fn(async () => undefined)
  };
}
async function opened(client = api()) {
  const session = new ModelSettingsDraft(client, () => "synthetic-request");
  await session.load();
  return { session, client };
}

describe("model settings draft isolation", () => {
  it("shows the classic default and saves folding without running a connection test", async () => {
    const { session, client } = await opened();
    const render = () => renderToStaticMarkup(createElement(ModelSettingsForm, { session, api: client, onClose() {}, registerClose() {} }));
    expect(render()).toContain("传统压缩");
    session.edit({ contextMode: "folding" });
    expect(session.dirty).toBe(true);
    expect(render()).toContain("主动折叠");
    expect(render()).toContain("50%");
    expect(render()).toContain("90%");
    vi.mocked(client.saveModelSettings).mockResolvedValue({ ...view(2), contextMode: "folding" });
    expect(await session.save()).toBe(true);
    expect(session.dirty).toBe(false);
    expect(client.saveModelSettings).toHaveBeenCalledWith(expect.objectContaining({ contextMode: "folding" }));
    expect(client.testModelSettings).not.toHaveBeenCalled();
  });

  it("detects then saves the exact successful draft through one explicit action", async () => {
    const { session, client } = await opened();
    vi.mocked(client.testModelSettings).mockResolvedValue({ ...success, settings: { ...view(2), status: "ready" } });
    session.confirm(true);
    expect(await session.testAndSave()).toBe(true);
    expect(client.testModelSettings).toHaveBeenCalledOnce();
    expect(client.testModelSettings).toHaveBeenCalledWith(expect.objectContaining({ saveOnSuccess: true, expectedRevision: 1 }));
    expect(client.saveModelSettings).not.toHaveBeenCalled();
    expect(session.snapshot().saved?.status).toBe("ready");
    expect(session.snapshot().notice).toContain("已保存并生效");
  });

  it("does not auto-save failed, cancelled, or subsequently edited detection drafts", async () => {
    for (const action of ["fail", "cancel", "edit"] as const) {
      const client = api();
      const pending = deferred<ModelTestResult>();
      vi.mocked(client.testModelSettings).mockReturnValue(pending.promise);
      const { session } = await opened(client);
      session.confirm(true);
      const run = session.testAndSave();
      if (action === "cancel") session.cancelTest();
      if (action === "edit") session.edit({ model: "another-model" });
      pending.resolve({ ...success, ok: action !== "fail" });
      expect(await run).toBe(false);
      expect(client.saveModelSettings).not.toHaveBeenCalled();
    }
  });
  it("does not label detection successful unless its atomic save returns ready", async () => {
    const { session, client } = await opened();
    session.edit({ apiKey: "synthetic-new-key" });
    session.confirm(true);
    expect(await session.testAndSave()).toBe(false);
    expect(client.saveModelSettings).not.toHaveBeenCalled();
    expect(session.snapshot().saved?.status).toBe("unverified");
    expect(session.snapshot().test?.ok).toBe(false);
    expect(session.snapshot().error).toContain("配置状态未知");
    expect(session.snapshot().test?.message).toContain("配置状态未知");
    expect(session.snapshot().draft?.apiKey).toBe("synthetic-new-key");
  });

  it("serializes duplicate detection, cancellation, and saving until the original request settles", async () => {
    const client = api();
    const pending = deferred<ModelTestResult>();
    vi.mocked(client.testModelSettings).mockReturnValue(pending.promise);
    const { session } = await opened(client);
    session.confirm(true);
    const run = session.testAndSave();
    expect(await session.testAndSave()).toBe(false);
    session.cancelTest();
    session.cancelTest();
    session.edit({ model: "edited-while-cancelling" });
    expect(session.snapshot().operation).toBe("cancelling");
    expect(await session.save()).toBe(false);
    session.confirm(true);
    expect(await session.testAndSave()).toBe(false);
    expect(client.cancelModelTest).toHaveBeenCalledOnce();
    expect(client.testModelSettings).toHaveBeenCalledOnce();
    pending.resolve({ ...success, ok: false, message: "检测已取消" });
    expect(await run).toBe(false);
    expect(session.snapshot().operation).toBeNull();
    expect(session.snapshot().draft?.model).toBe("edited-while-cancelling");
    expect(session.snapshot().notice).toContain("已取消检测");
  });

  it("reflects a saved result that wins cancellation without overwriting subsequent edits", async () => {
    const client = api();
    const pending = deferred<ModelTestResult>();
    vi.mocked(client.testModelSettings).mockReturnValue(pending.promise);
    const changed = vi.fn();
    const session = new ModelSettingsDraft(client, () => "synthetic-request", changed);
    await session.load();
    session.confirm(true);
    const run = session.testAndSave();
    session.edit({ model: "newer-draft" });
    pending.resolve({ ...success, settings: { ...view(2), status: "ready" } });
    await run;
    expect(session.snapshot().saved?.revision).toBe(2);
    expect(session.snapshot().saved?.status).toBe("ready");
    expect(session.snapshot().draft?.model).toBe("newer-draft");
    expect(session.snapshot().notice).toContain("当前修改仍未保存");
    expect(changed).toHaveBeenCalledOnce();
  });

  it("clears a submitted secret when its save wins cancellation and no later edits exist", async () => {
    const client = api();
    const pending = deferred<ModelTestResult>();
    vi.mocked(client.testModelSettings).mockReturnValue(pending.promise);
    const { session } = await opened(client);
    session.edit({ apiKey: "synthetic-new-key" });
    session.confirm(true);
    const run = session.testAndSave();
    session.cancelTest();
    pending.resolve({ ...success, settings: { ...view(2), status: "ready" } });
    await run;
    expect(session.snapshot().draft?.apiKey).toBe("");
    expect(session.snapshot().notice).toContain("取消前已保存生效");
  });

  it("refreshes surrounding availability if a committed save finishes after the panel closes", async () => {
    const client = api();
    const pending = deferred<ModelTestResult>();
    vi.mocked(client.testModelSettings).mockReturnValue(pending.promise);
    const changed = vi.fn();
    const session = new ModelSettingsDraft(client, () => "synthetic-request", changed);
    await session.load();
    session.edit({ apiKey: "synthetic-new-key" });
    session.confirm(true);
    const run = session.testAndSave();
    session.dispose();
    pending.resolve({ ...success, settings: { ...view(2), status: "ready" } });
    await run;
    expect(session.snapshot().draft).toBeNull();
    expect(JSON.stringify(session.snapshot())).not.toContain("synthetic-new-key");
    expect(changed).toHaveBeenCalledOnce();
  });

  it("never loads a saved key into the draft, saves with its revision, then clears the entered key", async () => {
    const { session, client } = await opened();
    expect(session.snapshot().draft?.apiKey).toBe("");
    session.edit({ apiKey: "synthetic-secret" });
    expect(session.dirty).toBe(true);
    expect(await session.save()).toBe(true);
    expect(client.saveModelSettings).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "synthetic-secret", expectedRevision: 1 }));
    expect(session.snapshot().draft?.apiKey).toBe("");
    expect(session.snapshot().saved?.revision).toBe(2);
    expect(session.dirty).toBe(false);
  });

  it("leaves a saved key untouched when the key input is blank", async () => {
    const { session, client } = await opened();
    session.edit({ model: "another-model" });
    await session.save();
    expect(client.saveModelSettings).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "", expectedRevision: 1 }));
  });

  it("switches to the provider's official defaults and removes any entered key and test consent", async () => {
    const { session } = await opened();
    session.edit({ apiKey: "synthetic-secret", customEndpointConfirmed: true });
    session.confirm(true);
    session.selectProvider("openai");
    expect(session.snapshot().draft).toEqual({ provider: "openai", model: "openai-test-model", baseURL: "https://api.openai.com/v1", apiKey: "", authentication: "api-key", customEndpointConfirmed: false });
    expect(session.snapshot().confirmed).toBe(false);
    expect(session.snapshot().models[0].id).toBe("openai-test-model");
  });

  it("requires explicit paid synthetic-test confirmation and a later save to apply proof", async () => {
    const { session, client } = await opened();
    await session.testConnection();
    expect(client.testModelSettings).not.toHaveBeenCalled();
    session.confirm(true);
    await session.testConnection();
    expect(client.testModelSettings).toHaveBeenCalledWith(expect.objectContaining({ confirmed: true, expectedRevision: 1, requestId: "synthetic-request" }));
    expect(session.snapshot().saved?.revision).toBe(1);
    expect(session.snapshot().saved?.status).toBe("unverified");
    expect(client.saveModelSettings).not.toHaveBeenCalled();
    expect(session.snapshot().confirmed).toBe(false);
    const html = renderToStaticMarkup(createElement(ModelSettingsForm, { session, api: client, onClose() {}, registerClose() {} }));
    expect(html).toContain("检测通过，保存后生效。");
    expect(session.dirty).toBe(false);
    await session.save();
    expect(client.saveModelSettings).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 1 }));
  });

  it("keeps a tested unsaved key in memory until the draft is saved", async () => {
    const { session } = await opened();
    session.edit({ apiKey: "synthetic-new-key" });
    session.confirm(true);
    await session.testConnection();
    expect(session.snapshot().draft?.apiKey).toBe("synthetic-new-key");
    expect(session.dirty).toBe(true);
    expect(session.snapshot().test?.ok).toBe(true);
    await session.save();
    expect(session.snapshot().draft?.apiKey).toBe("");
  });

  it("cancels on edit and ignores late test results from the previous provider", async () => {
    const pending = deferred<ModelTestResult>();
    const client = api();
    vi.mocked(client.testModelSettings).mockReturnValue(pending.promise);
    const { session } = await opened(client);
    session.confirm(true);
    const run = session.testConnection();
    session.selectProvider("openai");
    pending.resolve(success);
    await run;
    expect(client.cancelModelTest).toHaveBeenCalledWith({ requestId: "synthetic-request" });
    expect(session.snapshot().draft?.provider).toBe("openai");
    expect(session.snapshot().test).toBeNull();
    expect(client.getModelSettings).toHaveBeenCalledTimes(1);
  });

  it("does not apply a late post-test settings refresh over a newer draft", async () => {
    const client = api();
    const { session } = await opened(client);
    const pending = deferred<ModelSettingsView>();
    vi.mocked(client.getModelSettings).mockReturnValue(pending.promise);
    session.confirm(true);
    const run = session.testConnection();
    await Promise.resolve();
    session.edit({ model: "newer-draft" });
    pending.resolve({ ...view(2), status: "ready" });
    await run;
    expect(session.snapshot().draft?.model).toBe("newer-draft");
    expect(session.snapshot().saved?.revision).toBe(1);
    expect(session.snapshot().test).toBeNull();
  });

  it("ignores old model-list responses after changing the provider", async () => {
    const pending = deferred<ModelListResult>();
    const client = api();
    vi.mocked(client.listModels).mockReturnValue(pending.promise);
    const { session } = await opened(client);
    const run = session.refreshModels();
    session.selectProvider("openai");
    pending.resolve({ models: [{ id: "stale-model", label: "Stale", supported: true }] });
    await run;
    expect(session.snapshot().models.map((model) => model.id)).toEqual(["openai-test-model"]);
  });

  it("preserves the draft on failed save without exposing raw errors", async () => {
    const client = api();
    vi.mocked(client.saveModelSettings).mockRejectedValue(new Error("response body synthetic-secret private-url"));
    const { session } = await opened(client);
    session.edit({ apiKey: "synthetic-secret" });
    expect(await session.save()).toBe(false);
    expect(session.snapshot().draft?.apiKey).toBe("synthetic-secret");
    expect(session.snapshot().error).not.toContain("synthetic-secret");
    expect(session.snapshot().error).not.toContain("private-url");
    expect(session.snapshot().saved?.revision).toBe(1);
  });

  it("blocks edits during a save and removes secrets on disposal despite late responses", async () => {
    const pending = deferred<ModelSettingsView>();
    const client = api();
    vi.mocked(client.saveModelSettings).mockReturnValue(pending.promise);
    const { session } = await opened(client);
    session.edit({ apiKey: "synthetic-secret" });
    const save = session.save();
    session.edit({ model: "late-edit" });
    expect(session.snapshot().draft?.model).toBe("deepseek-v4-pro");
    session.dispose();
    pending.resolve(view(2));
    await save;
    expect(session.snapshot().draft).toBeNull();
    expect(JSON.stringify(session.snapshot())).not.toContain("synthetic-secret");
  });

  it("deletes only a clean saved key using its current revision", async () => {
    const { session, client } = await opened();
    session.edit({ apiKey: "unsaved-key" });
    expect(await session.deleteKey()).toBe(false);
    expect(client.deleteModelKey).not.toHaveBeenCalled();
    session.edit({ apiKey: "" });
    expect(await session.deleteKey()).toBe(true);
    expect(client.deleteModelKey).toHaveBeenCalledWith({ expectedRevision: 1 });
    expect(session.snapshot().saved?.status).toBe("unconfigured");
    expect(session.snapshot().draft?.apiKey).toBe("");
  });

  it("refreshes surrounding availability only after successful mutations and tests", async () => {
    const client = api();
    const changed = vi.fn();
    const session = new ModelSettingsDraft(client, () => "synthetic-request", changed);
    await session.load();
    expect(changed).not.toHaveBeenCalled();
    await session.save();
    expect(changed).toHaveBeenCalledTimes(1);
    session.confirm(true);
    await session.testConnection();
    expect(changed).toHaveBeenCalledTimes(2);
    await session.deleteKey();
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it("cancels an active test and clears the draft when the panel is disposed", async () => {
    const client = api();
    const pending = deferred<ModelTestResult>();
    vi.mocked(client.testModelSettings).mockReturnValue(pending.promise);
    const { session } = await opened(client);
    session.edit({ apiKey: "synthetic-secret" });
    session.confirm(true);
    const run = session.testConnection();
    session.dispose();
    pending.resolve(success);
    await run;
    expect(client.cancelModelTest).toHaveBeenCalledWith({ requestId: "synthetic-request" });
    expect(session.snapshot().draft).toBeNull();
    expect(session.snapshot().test).toBeNull();
  });

  it("does not offer saved-key reuse or deletion after switching a keyless gateway draft to API key", async () => {
    const client = api();
    vi.mocked(client.getModelSettings).mockResolvedValue({ ...view(), authentication: "none", configured: true, keyHint: "无需 API key" });
    const { session } = await opened(client);
    session.edit({ authentication: "api-key" });
    const html = renderToStaticMarkup(createElement(ModelSettingsForm, { session, api: client, onClose() {}, registerClose() {} }));
    expect(html).toContain('placeholder="输入 API key"');
    expect(html).not.toContain("沿用");
    expect(html).not.toContain("删除密钥");
  });

  it("renders a nonmodal paper settings surface with explicit test consent and safe key hints", async () => {
    const { session, client } = await opened();
    const html = renderToStaticMarkup(createElement(ModelSettingsForm, { session, api: client, onClose() {}, registerClose() {} }));
    expect(html).toContain('aria-modal="false"');
    expect(html).toContain("模型与隐私");
    expect(html).toContain('type="password"');
    expect(html).toContain("••••1234");
    expect(html).toContain("允许发送测试文本");
    expect(html).toContain("检测并保存");
    expect(html.slice(0, html.indexOf("</header>"))).toContain("保存配置");
    expect(html).toContain("Base URL");
    expect(html).toContain("模型接口");
    expect(html).toContain('value="https://api.deepseek.com"');
    expect(html).toContain('aria-label="模型检测"');
    expect(html).toContain("删除密钥");
    expect(html).not.toContain("数据与费用");
    expect(html).not.toContain("<select");
    expect(html).not.toContain('type="checkbox" checked');
  });
});
