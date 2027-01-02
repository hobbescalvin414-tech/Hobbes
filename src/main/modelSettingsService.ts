import { createHash } from "node:crypto";
import { configuredEmbedding, embeddingEndpoint } from "../app/embedding";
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

  get contextMode() { return this.current?.contextMode ?? "classic"; }

  embedding() {
    if (process.env.HOBBES_EMBEDDING_URL || process.env.HOBBES_EMBEDDING_MODEL) return configuredEmbedding();
    const config = this.current;
    if (!config || !this.isReady() || config.provider!=="qwen" || !config.apiKey ||
      !isOfficialModelEndpoint("qwen",config.baseURL)) return;
    return embeddingEndpoint(config.baseURL.replace(/\/+$/,"")+"/embeddings","text-embedding-v4",config.apiKey);
  }

  view(): ModelSettingsView {
    const current = this.current;
    const ready = this.isReady();
    return {
      revision: current?.revision ?? 0,
      contextMode: this.contextMode,
      provider: current?.provider ?? "deepseek",
      baseURL: current?.baseURL ?? "https://api.deepseek.com",
      model: current?.model ?? "deepseek-v4-pro",
      configured: Boolean(current?.apiKey),
      authentication: current?.authentication ?? "api-key",
      customEndpointConfirmed: current?.customEndpointConfirmed === true,
      keyHint: current?.apiKey ? `••••${current.apiKey.length > 8 ? current.apiKey.slice(-4) : ""}` : "",
      status: this.loadError ? "storage-error" : !current || (!current.apiKey && current.authentication !== "none") ? "unconfigured" : ready ? "ready" : "unverified",
      message: this.loadError ? "无法读取模型设置，请检查系统密钥存储。"
        : this.store.lastWriteDurability === "uncertain" ? "请检查磁盘后重新保存。"
        : !this.initialized ? "正在读取设备模型设置。"
          : current?.migration?.includes("pending") ? "重启后清理旧配置中的明文密钥。" : undefined,
      verifiedAt: ready ? current?.verification?.checkedAt : undefined,
      providers: structuredClone(providerOptions)
    };
  }

  provider(): ProviderAdapter {
    if (!this.isReady() || !this.current) throw new RuntimeError("capability", "请先在“模型与隐私”中检测并保存。");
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
    return { model: view.model, baseURL: view.baseURL, configurationRevision: view.revision };
  }

  allowsCruise(confirmedAt?: string): boolean {
    const activatedAt = this.current?.activatedAt;
    return this.isReady() && Boolean(confirmedAt && activatedAt && Date.parse(confirmedAt) > Date.parse(activatedAt));
  }

  updateCruise<T>(expectedRevision: number | undefined, operation: () => Promise<T>): Promise<T> {
    return this.serialize(async () => {
      await this.initialize();
      if (expectedRevision === undefined) throw new Error("请重新开启巡航。");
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
      this.current = await this.store.save({
        ...config, contextMode: input.contextMode ?? this.contextMode,
        revision: input.expectedRevision, verification, activatedAt, migration: this.current?.migration
      }, input.expectedRevision);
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
      return { models: structuredClone(fallback), message: "可手动填写模型 ID。" };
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
      return { models: structuredClone(fallback), message: "刷新失败，显示推荐型号。" };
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
      if (!input.confirmed) return failed("请先允许发送测试文本。");
      if (this.tests.size) return failed("正在检测模型。");
      config = this.resolve(input);
    } catch (error) {
      return failed(error instanceof ModelSettingsInputError ? error.message : "服务地址无效。");
    }
    if (!resolveModelProfile(config.provider, config.model)) return failed("该模型尚未适配。");
    const controller = new AbortController();
    this.proof = undefined;
    this.tests.set(input.requestId, controller);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 5 * 60_000);
    try {
      const result = await this.probe(createModelProvider(config, this.fetcher(config)), controller.signal);
      if (controller.signal.aborted) return { ...result, ok: false, message: timedOut ? "检测超过五分钟。" : "检测已取消。" };
      if ((this.current?.revision ?? 0) !== input.expectedRevision) {
        return { ...result, ok: false, message: "配置已改变，请重新检测。" };
      }
      if (result.ok) {
        if (input.saveOnSuccess) {
          return await this.serialize(async () => {
            if (controller.signal.aborted) return { ...result, ok: false, message: timedOut ? "检测超过五分钟。" : "检测已取消。" };
            if ((this.current?.revision ?? 0) !== input.expectedRevision) return { ...result, ok: false, message: "配置已改变，请重新检测。" };
            const profile = resolveModelProfile(config.provider, config.model)!;
            const activatedAt = this.current && sameConfig(config, this.current) && this.isReady() && this.current.activatedAt
              ? this.current.activatedAt : new Date().toISOString();
            try {
              const committed = await this.store.save({
                ...config, contextMode: input.contextMode ?? this.contextMode,
                revision: input.expectedRevision, activatedAt, migration: this.current?.migration,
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
                message: settings.status === "ready" ? "配置已生效。" : "模型未就绪。" };
            } catch {
              return { ...result, ok: false, message: timedOut ? "检测超过五分钟。" : controller.signal.aborted ? "检测已取消。" : "检测通过，保存失败。" };
            }
          });
        }
        // Detection never publishes configuration. Only a subsequent explicit save
        // may consume this proof; cancelling a test therefore cannot activate a model.
        this.proof = { config, checkedAt: result.checkedAt, requestId: input.requestId };
        return { ...result, message: "检测通过，保存后生效。" };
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
    if (authentication === "none" && isOfficialModelEndpoint(input.provider, baseURL)) throw new ModelSettingsInputError("官方服务需要 API key。");
    const apiKey = authentication === "none" ? "" : input.apiKey?.trim() || (sameEndpoint ? existing?.apiKey ?? "" : "");
    if (!apiKey && authentication !== "none") throw new ModelSettingsInputError("请填写 API key。");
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
