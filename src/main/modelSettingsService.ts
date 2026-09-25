import { createHash } from "node:crypto";
import type { CruiseDisclosure } from "../domain/cruise";
import { createModelProvider, providerOptions, resolveModelProfile } from "../runtime/providers";
import { RuntimeError } from "../runtime/runtimeError";
import { DeepSeekChatAdapter, type ProviderReasoningLog } from "../runtime/deepSeekProvider";
import type { ProviderAdapter } from "../runtime/types";
import type { ModelDraft, ModelListResult, ModelSettingsView, ModelTestInput, ModelTestResult, SaveModelSettingsInput } from "../shared/modelSettings";
import { isOfficialModelEndpoint, modelEndpoint } from "./modelEndpoint";
import { relayModelFetch } from "./modelFetch";
import { modelFailureMessage, probeModel } from "./modelProbe";
import { ModelFailure } from "../runtime/providers/transport";
import type { ModelSettingsStore, StoredModelSettings } from "./modelSettingsStore";

const MAX_VERIFICATION_AGE = 30 * 24 * 60 * 60 * 1000;
type ResolvedDraft = Pick<StoredModelSettings, "provider" | "baseURL" | "model" | "apiKey" | "authentication" | "customEndpointConfirmed">;
type Proof = { config: ResolvedDraft; checkedAt: string; requestId: string };
class ModelSettingsInputError extends Error {}

export class ModelSettingsService {
  private current: StoredModelSettings | null = null;
  private loadError = false;
  private initialized = false;
  private loading?: Promise<void>;
  private proof?: Proof;
  private readonly tests = new Map<string, AbortController>();
  private readonly listeners = new Set<() => void>();
  private pending: Promise<unknown> = Promise.resolve();
  private active?: { revision: number; provider: ProviderAdapter };

  constructor(
    private readonly store: ModelSettingsStore,
    private readonly probe = probeModel,
    private readonly request: typeof fetch = fetch,
    private readonly reasoningLog?: ProviderReasoningLog,
    private readonly relayRequest: typeof fetch = relayModelFetch
  ) {}

  initialize(): Promise<void> {
    this.loading ??= (async () => {
      try { this.current = await this.store.migrateLegacy(); }
      catch { this.loadError = true; }
      finally { this.initialized = true; this.notify(); }
    })();
    return this.loading;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  view(): ModelSettingsView {
    const current = this.current;
    const ready = this.isReady();
    return {
      revision: current?.revision ?? 0,
      provider: current?.provider ?? "deepseek",
      baseURL: current?.baseURL ?? "https://api.deepseek.com",
      model: current?.model ?? "deepseek-v4-pro",
      configured: Boolean(current?.apiKey),
      authentication: current?.authentication ?? "api-key",
      customEndpointConfirmed: current?.customEndpointConfirmed === true,
      keyHint: current?.apiKey ? `••••${current.apiKey.length > 8 ? current.apiKey.slice(-4) : ""}` : "",
      status: this.loadError ? "storage-error" : !current || (!current.apiKey && current.authentication !== "none") ? "unconfigured" : ready ? "ready" : "unverified",
      message: this.loadError ? "无法安全读取模型设置。写作与保存仍可使用，请检查系统密钥存储后重新打开应用。"
        : this.store.lastWriteDurability === "uncertain" ? "设置已写入，但磁盘持久性尚未确认。请检查设备存储后重新保存。"
        : !this.initialized ? "正在读取设备模型设置。"
          : current?.migration?.includes("pending") ? "密钥已加密，但旧配置的明文清理尚未完成。请重新打开应用完成迁移。" : undefined,
      verifiedAt: ready ? current?.verification?.checkedAt : undefined,
      providers: structuredClone(providerOptions)
    };
  }

  provider(): ProviderAdapter {
    if (!this.isReady() || !this.current) throw new RuntimeError("capability", "请在“模型与隐私”中保存配置并完成连接与能力检测。");
    if (this.active?.revision !== this.current.revision) {
      this.active = { revision: this.current.revision, provider: this.current.provider === "deepseek"
        ? new DeepSeekChatAdapter({ ...this.current, reasoningLog: this.reasoningLog }, this.fetcher(this.current))
        : createModelProvider(this.current, this.fetcher(this.current)) };
    }
    return this.active.provider;
  }

  isReady(): boolean {
    const config = this.current;
    if (this.loadError || !config || (!config.apiKey && config.authentication !== "none") || !config.verification) return false;
    try {
      modelEndpoint(config.provider, config.baseURL);
      if (config.authentication === "none" && isOfficialModelEndpoint(config.provider, config.baseURL)) return false;
      if (!isOfficialModelEndpoint(config.provider, config.baseURL) && !config.customEndpointConfirmed) return false;
      const profile = resolveModelProfile(config.provider, config.model);
      const time = Date.parse(config.verification.checkedAt);
      return Boolean(profile && profile.version === config.verification.profileVersion
        && config.verification.fingerprint === fingerprint(config)
        && Number.isFinite(time) && time <= Date.now() && Date.now() - time < MAX_VERIFICATION_AGE);
    } catch { return false; }
  }

  disclosure(): CruiseDisclosure {
    const view = this.view();
    return {
      provider: view.provider, model: view.model, configurationRevision: view.revision,
      sentData: ["活动正文", "StoryInfo", "活动作者批注", "相关 Project Memory"],
      excludedData: ["废稿", "recovery", "其他项目", "界面偏好", "API key"],
      notice: `${this.isReady() ? "" : "模型尚未验证；请先前往“模型与隐私”。"}请求发送至 ${view.baseURL}。安静巡航会发送上述内容并产生费用。模型服务或中转站可能保留输入；本地加密不等于服务端零留存。`
    };
  }

  allowsCruise(confirmedAt?: string): boolean {
    const activatedAt = this.current?.activatedAt;
    return this.isReady() && Boolean(confirmedAt && activatedAt && Date.parse(confirmedAt) > Date.parse(activatedAt));
  }

  updateCruise<T>(expectedRevision: number | undefined, operation: () => Promise<T>): Promise<T> {
    return this.serialize(async () => {
      await this.initialize();
      if (expectedRevision === undefined) throw new Error("请重新打开巡航说明，确认当前模型与费用。");
      this.assertRevision(expectedRevision);
      if (!this.isReady()) throw new Error("请先在“模型与隐私”中验证并保存模型配置。");
      return operation();
    });
  }

  save(input: SaveModelSettingsInput): Promise<ModelSettingsView> {
    return this.serialize(async () => {
      await this.initialize();
      this.assertRevision(input.expectedRevision);
      const config = this.resolve(input);
      const same = this.current && sameConfig(config, this.current);
      const proof = this.proof && Date.now() - Date.parse(this.proof.checkedAt) < 10 * 60_000 && sameConfig(config, this.proof.config) ? this.proof : undefined;
      const profile = resolveModelProfile(config.provider, config.model);
      const verification = proof && profile ? { fingerprint: fingerprint(config), checkedAt: proof.checkedAt, profileVersion: profile.version }
        : same ? this.current?.verification : undefined;
      const activatedAt = same && this.isReady() && this.current?.activatedAt ? this.current.activatedAt : new Date().toISOString();
      this.current = await this.store.save({ ...config, revision: input.expectedRevision, verification, activatedAt, migration: this.current?.migration }, input.expectedRevision);
      this.loadError = false;
      this.proof = undefined;
      this.active = undefined;
      this.notify();
      return this.view();
    });
  }

  deleteKey(expectedRevision: number): Promise<ModelSettingsView> {
    return this.serialize(async () => {
      await this.initialize();
      this.assertRevision(expectedRevision);
      if (!this.current) return this.view();
      this.cancelAll();
      this.current = await this.store.save({ ...this.current, authentication: "api-key", apiKey: "", verification: undefined }, expectedRevision);
      this.active = undefined;
      this.proof = undefined;
      this.notify();
      return this.view();
    });
  }

  async listModels(input: ModelDraft): Promise<ModelListResult> {
    await this.initialize();
    const config = this.resolve(input);
    const fallback = providerOptions.find((item) => item.id === config.provider)?.models ?? [];
    if (config.provider === "doubao" || config.provider === "qwen") {
      return { models: structuredClone(fallback), message: "显示已知型号。此 Provider 的模型发现接口尚未验证；可手动填写模型名，未知型号不会自动启用。" };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await this.fetcher(config)(`${config.baseURL}/models`, {
        redirect: "error", signal: controller.signal,
        headers: config.provider === "anthropic"
          ? { ...(config.apiKey ? { "x-api-key": config.apiKey } : {}), "anthropic-version": "2023-06-01" }
          : config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}
      });
      if (!response.ok) throw new Error("list failed");
      const raw = await readBoundedJson(response, 512_000);
      const data = raw && typeof raw === "object" && "data" in raw ? raw.data : undefined;
      if (!Array.isArray(data)) throw new Error("list failed");
      const ids = new Set(fallback.map((item) => item.id));
      for (const value of data.slice(0, 1000)) {
        if (value && typeof value === "object" && "id" in value && typeof value.id === "string" && (!config.apiKey || !value.id.includes(config.apiKey)) && /^[a-zA-Z0-9_.:/-]{1,200}$/.test(value.id)) ids.add(value.id);
      }
      return { models: [...ids].map((id) => ({ id, label: id, supported: Boolean(resolveModelProfile(config.provider, id)) })) };
    } catch {
      return { models: structuredClone(fallback), message: "模型列表暂不可用，已保留推荐型号；这不代表连接或能力检测通过。" };
    } finally { clearTimeout(timer); }
  }

  async test(input: ModelTestInput): Promise<ModelTestResult> {
    await this.initialize();
    // Any new attempt replaces the previous draft proof, including local validation failures.
    this.proof = undefined;
    const failed = (message: string): ModelTestResult => ({ ok: false, message, checkedAt: new Date().toISOString(), checks: [] });
    let config: ResolvedDraft;
    try {
      this.assertRevision(input.expectedRevision);
      if (!input.confirmed) return failed("请先确认合成检测的费用与数据边界。");
      if (this.tests.size) return failed("已有模型检测正在运行，请先取消或等待完成。");
      config = this.resolve(input);
    } catch (error) {
      return failed(error instanceof ModelSettingsInputError ? error.message : "Base URL 无效，请检查 HTTPS 地址及目标主机。");
    }
    if (!resolveModelProfile(config.provider, config.model)) return failed("这个模型 ID 尚未适配，检测请求未发送。请从模型列表选择已适配的型号。");
    const controller = new AbortController();
    this.proof = undefined;
    this.tests.set(input.requestId, controller);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 5 * 60_000);
    try {
      const result = await this.probe(createModelProvider(config, this.fetcher(config)), controller.signal);
      if (controller.signal.aborted) return { ...result, ok: false, message: timedOut ? "检测等待超过五分钟，已停止请求。配置未启用，请稍后重试。" : "检测已取消。" };
      if ((this.current?.revision ?? 0) !== input.expectedRevision) {
        return { ...result, ok: false, message: "检测期间配置已改变，请重新检测当前配置。" };
      }
      if (result.ok) {
        if (input.saveOnSuccess) {
          return await this.serialize(async () => {
            if (controller.signal.aborted) return { ...result, ok: false, message: timedOut ? "检测等待超过五分钟，配置未启用。" : "检测已取消，配置未启用。" };
            if ((this.current?.revision ?? 0) !== input.expectedRevision) return { ...result, ok: false, message: "检测期间配置已改变，请重新检测当前配置。" };
            const profile = resolveModelProfile(config.provider, config.model)!;
            const activatedAt = this.current && sameConfig(config, this.current) && this.isReady() && this.current.activatedAt
              ? this.current.activatedAt : new Date().toISOString();
            try {
              const committed = await this.store.save({
                ...config, revision: input.expectedRevision, activatedAt, migration: this.current?.migration,
                verification: { fingerprint: fingerprint(config), checkedAt: result.checkedAt, profileVersion: profile.version }
              }, input.expectedRevision, { signal: controller.signal });
              // Store publication is the commit point. Cancellation after publication
              // cannot undo a saved configuration; report its actual committed state.
              this.current = committed;
              this.active = undefined;
              this.proof = undefined;
              this.notify();
              const settings = this.view();
              return { ...result, ok: settings.status === "ready", settings,
                message: settings.status === "ready" ? "检测通过，配置已保存并生效，可以开启后台阅读。" : "检测完成，但配置未就绪，请检查配置状态。" };
            } catch {
              return { ...result, ok: false, message: timedOut ? "检测等待超过五分钟，配置未启用。" : controller.signal.aborted ? "检测已取消，配置未启用。" : "检测通过，但保存失败，配置尚未启用。请检查设备存储后重试。" };
            }
          });
        }
        // Detection never publishes configuration. Only a subsequent explicit save
        // may consume this proof; cancelling a test therefore cannot activate a model.
        this.proof = { config, checkedAt: result.checkedAt, requestId: input.requestId };
        return { ...result, message: "连接与工具能力检测通过。请点击保存配置，应用检测结果。" };
      }
      return result;
    } catch (error) {
      // Only normalized adapter/runtime codes cross the boundary. Never return raw
      // fetch, constructor, keychain, or provider messages (even from injected probes).
      const code = timedOut ? "deadline" : controller.signal.aborted ? "cancelled"
        : error instanceof RuntimeError || error instanceof ModelFailure ? error.code : "provider";
      return failed(modelFailureMessage(code));
    } finally {
      clearTimeout(timer);
      this.tests.delete(input.requestId);
    }
  }

  cancel(requestId: string): void {
    this.tests.get(requestId)?.abort();
    if (this.proof?.requestId === requestId) this.proof = undefined;
  }
  cancelAll(): void { for (const controller of this.tests.values()) controller.abort(); this.proof = undefined; }

  private resolve(input: ModelDraft): ResolvedDraft {
    const baseURL = modelEndpoint(input.provider, input.baseURL);
    const existing = this.current;
    let sameEndpoint = false;
    if (existing?.provider === input.provider) {
      try { sameEndpoint = modelEndpoint(existing.provider, existing.baseURL) === baseURL; }
      catch { /* A bad legacy endpoint must not prevent saving a corrected draft. */ }
    }
    const officialDefault = providerOptions.find((option) => option.id === input.provider)?.baseURL;
    const confirmed = input.customEndpointConfirmed === true || (sameEndpoint && existing?.customEndpointConfirmed === true);
    if (baseURL !== officialDefault && !confirmed) {
      throw new ModelSettingsInputError("请确认此 Base URL 会接收密钥和模型请求。");
    }
    const authentication = input.authentication ?? "api-key";
    if (authentication === "none" && isOfficialModelEndpoint(input.provider, baseURL)) throw new ModelSettingsInputError("官方服务需要 API key；无需密钥模式仅用于明确支持它的自定义网关。");
    const apiKey = authentication === "none" ? "" : input.apiKey?.trim() || (sameEndpoint ? existing?.apiKey ?? "" : "");
    if (!apiKey && authentication !== "none") throw new ModelSettingsInputError("请填写 API key；如果中转站无需客户端密钥，请选择“无需 API key”。");
    if (!/^[a-zA-Z0-9_.:/-]{1,200}$/.test(input.model)) throw new ModelSettingsInputError("模型名称格式无效。");
    return { provider: input.provider, baseURL, model: input.model, apiKey, authentication, customEndpointConfirmed: confirmed };
  }

  private fetcher(config: ResolvedDraft): typeof fetch {
    return isOfficialModelEndpoint(config.provider, config.baseURL) ? this.request : this.relayRequest;
  }

  private assertRevision(revision: number): void {
    if (this.loadError) throw new ModelSettingsInputError("模型设置读取失败，请先恢复系统密钥存储后重新打开应用。");
    if ((this.current?.revision ?? 0) !== revision) throw new ModelSettingsInputError("模型设置已改变，请刷新页面后重试。");
  }
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation, operation);
    this.pending = result.catch(() => undefined);
    return result;
  }
  private notify(): void { for (const listener of this.listeners) { try { listener(); } catch { /* isolated */ } } }
}

function fingerprint(config: ResolvedDraft): string {
  return createHash("sha256").update(JSON.stringify([config.provider, config.baseURL, config.model, config.authentication ?? "api-key"])).digest("hex");
}
function sameConfig(left: ResolvedDraft, right: ResolvedDraft): boolean {
  return left.provider === right.provider && left.baseURL === right.baseURL && left.model === right.model && left.apiKey === right.apiKey && (left.authentication ?? "api-key") === (right.authentication ?? "api-key");
}
async function readBoundedJson(response: Response, maximum: number): Promise<unknown> {
  if (!response.body) throw new Error("Missing model list");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) throw new Error("Model list too large");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
