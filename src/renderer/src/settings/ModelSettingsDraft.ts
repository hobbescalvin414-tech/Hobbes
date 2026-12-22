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
      || (saved.contextMode ?? "classic") !== (draft.contextMode ?? "classic")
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
      draft: {
        provider: saved.provider, model: saved.model, baseURL: saved.baseURL, apiKey: "",
        ...(saved.contextMode ? { contextMode: saved.contextMode } : {}),
        ...(saved.authentication === "none" ? { authentication: "none" as const } : {}), customEndpointConfirmed: false
      },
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
      if (this.current(version)) this.update({ error: "配置读取失败，请重试。" });
    } finally {
      if (this.current(version)) this.update({ operation: null });
    }
  }

  edit(change: Partial<ModelDraft>): void {
    if (!this.state.draft || this.disposed || ["loading", "saving", "deleting"].includes(this.state.operation ?? "")) return;
    this.cancelTest();
    this.version += 1;
    this.update({ draft: { ...this.state.draft, ...change }, operation: this.requestId ? "cancelling" : null, confirmed: false, error: null, notice: this.requestId ? "正在取消上次检测…" : null, test: null });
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
      this.update({ notice: next.status === "ready" ? "配置已生效。" : "已保存，待检测。" });
      return true;
    } catch {
      if (this.current(version)) this.update({ error: "配置保存失败。" });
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
      if (this.current(version)) this.update({ models: result.models, notice: result.message ?? "已刷新模型列表。" });
    } catch {
      if (this.current(version)) this.update({ error: "刷新失败，请检查地址和密钥。" });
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
            this.update({ notice: this.dirty ? "旧配置已生效，当前修改仍未保存。" : "配置在取消前已保存生效。" });
          }
          this.changed();
        }
        return;
      }
      if (saveOnSuccess) {
        if (result.ok && result.settings?.status === "ready") {
          this.accept(result.settings);
          this.update({ test: result, notice: "配置已保存并生效。" });
          this.changed();
        } else {
          const message = result.ok ? "配置状态未知，请重试。" : result.message;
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
          if (this.current(version)) this.update({ error: "请重新打开设置。" });
        }
        if (this.current(version)) this.changed();
      }
    } catch {
      if (this.current(version)) this.update({ error: "模型检测失败。" });
    } finally {
      if (this.requestId === requestId) {
        const cancelled = this.cancellationRequested;
        this.requestId = null;
        this.cancellationRequested = false;
        this.update({ operation: null, confirmed: false, ...(cancelled && !committedAfterCancel ? { notice: "已取消检测。" } : {}) });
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
      if (!this.disposed && this.requestId === requestId) this.update({ notice: "取消失败，等待检测结束。" });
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
      this.update({ notice: "密钥已删除。" });
      return true;
    } catch {
      if (this.current(version)) this.update({ error: "删除密钥失败。" });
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
