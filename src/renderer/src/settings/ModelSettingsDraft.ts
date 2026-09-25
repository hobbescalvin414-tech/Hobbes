import type { ModelDraft, ModelProvider, ModelSettingsApi, ModelSettingsView, ModelOption, ModelTestResult } from "../../../shared/modelSettings";

export type ModelSettingsState = {
  saved: ModelSettingsView | null;
  draft: ModelDraft | null;
  models: ModelOption[];
  operation: "loading" | "saving" | "testing" | "cancelling" | "models" | "deleting" | null;
  confirmed: boolean;
  error: string | null;
  notice: string | null;
  test: ModelTestResult | null;
};

/** One opened settings draft. Secrets live only in this in-memory draft. */
export class ModelSettingsDraft {
  private state: ModelSettingsState = {
    saved: null, draft: null, models: [], operation: "loading", confirmed: false, error: null, notice: null, test: null
  };
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private disposed = false;
  private requestId: string | null = null;
  private cancellationRequested = false;

  constructor(
    private readonly api: ModelSettingsApi,
    private readonly nextId: () => string = () => crypto.randomUUID(),
    private readonly onChanged?: () => void
  ) {}

  snapshot = (): ModelSettingsState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get dirty(): boolean {
    const { saved, draft } = this.state;
    return !!saved && !!draft && (saved.provider !== draft.provider || saved.model !== draft.model
      || saved.baseURL !== draft.baseURL || (saved.authentication ?? "api-key") !== (draft.authentication ?? "api-key") || !!draft.apiKey?.trim());
  }

  private update(value: Partial<ModelSettingsState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...value };
    this.listeners.forEach((listener) => listener());
  }

  private changed(): void {
    try { this.onChanged?.(); } catch { /* A view refresh cannot change a saved configuration. */ }
  }

  private current(version: number): boolean { return !this.disposed && version === this.version; }

  private accept(saved: ModelSettingsView): void {
    this.update({
      saved,
      draft: { provider: saved.provider, model: saved.model, baseURL: saved.baseURL, apiKey: "", ...(saved.authentication === "none" ? { authentication: "none" as const } : {}), customEndpointConfirmed: false },
      models: saved.providers.find((provider) => provider.id === saved.provider)?.models ?? [],
      confirmed: false, test: null
    });
  }

  async load(): Promise<void> {
    const version = ++this.version;
    this.update({ operation: "loading", error: null });
    try {
      const saved = await this.api.getModelSettings();
      if (this.current(version)) this.accept(saved);
    } catch {
      if (this.current(version)) this.update({ error: "无法读取模型配置。你可以继续写作，稍后重试。" });
    } finally {
      if (this.current(version)) this.update({ operation: null });
    }
  }

  edit(change: Partial<ModelDraft>): void {
    if (!this.state.draft || this.disposed || ["loading", "saving", "deleting"].includes(this.state.operation ?? "")) return;
    this.cancelTest();
    this.version += 1;
    this.update({ draft: { ...this.state.draft, ...change }, operation: this.requestId ? "cancelling" : null, confirmed: false, error: null, notice: this.requestId ? "正在取消原配置的检测，修改已保留。" : null, test: null });
  }

  selectProvider(provider: ModelProvider): void {
    if (this.disposed || ["loading", "saving", "deleting"].includes(this.state.operation ?? "")) return;
    const option = this.state.saved?.providers.find((item) => item.id === provider);
    if (!option) return;
    this.edit({ authentication: "api-key", provider, model: option.models.find((model) => model.supported)?.id ?? option.models[0]?.id ?? "", baseURL: option.baseURL, apiKey: "", customEndpointConfirmed: false });
    this.update({ models: option.models });
  }

  confirm(value: boolean): void { this.update({ confirmed: value }); }

  async save(): Promise<boolean> {
    const { draft, saved } = this.state;
    if (!draft || !saved || this.state.operation || this.disposed) return false;
    const version = ++this.version;
    this.update({ operation: "saving", error: null, notice: null });
    try {
      const next = await this.api.saveModelSettings({ ...draft, expectedRevision: saved.revision });
      if (!this.current(version)) return false;
      this.accept(next);
      this.changed();
      this.update({ notice: next.status === "ready" ? "配置已保存并可用。下一次任务会使用它。" : "配置已保存，尚未启用。请点击“检测并保存”，通过后即可开启后台阅读。" });
      return true;
    } catch {
      if (this.current(version)) this.update({ error: "保存失败。请检查模型、Base URL和密钥；若配置已在别处改变，请关闭并重新打开。当前草稿仍保留。" });
      return false;
    } finally {
      if (this.current(version)) this.update({ operation: null });
    }
  }

  async refreshModels(): Promise<void> {
    const { draft } = this.state;
    if (!draft || this.state.operation || this.disposed) return;
    const version = ++this.version;
    this.update({ operation: "models", error: null, notice: null });
    try {
      const result = await this.api.listModels({ ...draft });
      if (this.current(version)) this.update({ models: result.models, notice: result.message ?? "已刷新模型列表。列出模型不代表已通过能力测试。" });
    } catch {
      if (this.current(version)) this.update({ error: "无法刷新模型列表。请检查Base URL与密钥，或继续使用已列出的模型。" });
    } finally {
      if (this.current(version)) this.update({ operation: null });
    }
  }

  async testConnection(saveOnSuccess = false): Promise<void> {
    const { draft, saved, confirmed } = this.state;
    if (!draft || !saved || !confirmed || this.state.operation || this.disposed) return;
    const version = ++this.version;
    const requestId = this.nextId();
    this.requestId = requestId;
    this.cancellationRequested = false;
    this.update({ operation: "testing", error: null, notice: null, test: null });
    let committedAfterCancel = false;
    try {
      const result = await this.api.testModelSettings({ ...draft, requestId, expectedRevision: saved.revision, confirmed: true, ...(saveOnSuccess ? { saveOnSuccess: true } : {}) });
      if (!this.current(version)) {
        // Publication can win a cancellation race. Reflect the actual saved state
        // without replacing any edits made while the old request was finishing.
        if (result.ok && result.settings?.status === "ready") {
          committedAfterCancel = true;
          if (!this.disposed) {
            if (JSON.stringify(this.state.draft) === JSON.stringify(draft)) this.accept(result.settings);
            else this.update({ saved: result.settings });
            this.update({ notice: "检测在取消前已保存生效。" + (this.dirty ? "当前修改仍未保存。" : "可以开启后台阅读。") });
          }
          this.changed();
        }
        return;
      }
      if (saveOnSuccess) {
        if (result.ok && result.settings?.status === "ready") {
          this.accept(result.settings);
          this.update({ test: result, notice: "检测通过，配置已保存并生效，可以开启后台阅读。" });
          this.changed();
        } else {
          const message = result.ok ? "检测返回了成功，但未确认配置已经保存生效。请重试。" : result.message;
          this.update({ test: { ...result, ok: false, message }, error: message });
        }
        return;
      }
      this.update({ test: result });
      // Testing returns a temporary proof and does not activate configuration.
      // Keep this exact draft until the author saves or explicitly discards it.
      if (result.ok) {
        try {
          const next = await this.api.getModelSettings();
          if (this.current(version)) this.update({ saved: next });
        } catch {
          if (this.current(version)) this.update({ error: "测试已完成，但未能刷新保存状态。请重新打开配置后确认。" });
        }
        if (this.current(version)) this.changed();
      }
    } catch {
      if (this.current(version)) this.update({ error: "测试未完成。请检查密钥、模型权限、账户余额与Base URL后重试。" });
    } finally {
      if (this.requestId === requestId) {
        const cancelled = this.cancellationRequested;
        this.requestId = null;
        this.cancellationRequested = false;
        this.update({ operation: null, confirmed: false, ...(cancelled && !committedAfterCancel ? { notice: "已取消检测。当前配置草稿已保留。" } : {}) });
      }
    }
  }

  async testAndSave(): Promise<boolean> {
    if (!this.state.confirmed || this.state.operation || this.disposed) return false;
    await this.testConnection(true);
    return !this.disposed && this.state.test?.ok === true && this.state.saved?.status === "ready";
  }

  cancelTest(): void {
    if (!this.requestId || this.cancellationRequested) return;
    const requestId = this.requestId;
    this.cancellationRequested = true;
    this.version += 1;
    this.update({ operation: "cancelling", confirmed: false, test: null, notice: "正在取消检测…" });
    void this.api.cancelModelTest({ requestId }).catch(() => {
      if (!this.disposed && this.requestId === requestId) this.update({ notice: "取消请求未送达，正在等待当前检测结束。" });
    });
  }

  async deleteKey(): Promise<boolean> {
    const { saved } = this.state;
    if (!saved || this.state.operation || this.dirty || this.disposed) return false;
    const version = ++this.version;
    this.update({ operation: "deleting", error: null, notice: null });
    try {
      const next = await this.api.deleteModelKey({ expectedRevision: saved.revision });
      if (!this.current(version)) return false;
      this.accept(next);
      this.changed();
      this.update({ notice: "已删除保存的密钥。新的模型任务已停用，写作与保存仍可继续。" });
      return true;
    } catch {
      if (this.current(version)) this.update({ error: "删除密钥失败，原配置未确认改变。请重新打开后检查。" });
      return false;
    } finally {
      if (this.current(version)) this.update({ operation: null });
    }
  }

  dispose(): void {
    this.cancelTest();
    this.version += 1;
    this.disposed = true;
    this.state = { ...this.state, draft: null, test: null };
    this.listeners.clear();
  }
}
