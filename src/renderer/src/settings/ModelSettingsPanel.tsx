import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ModelSettingsApi, ModelSettingsView } from "../../../shared/modelSettings";
import { PreferenceSelect } from "../writing/PreferenceSelect";
import { ModelSettingsDraft } from "./ModelSettingsDraft";
import "./modelSettings.css";

export type ModelSettingsClose = (afterClose?: () => void) => void;
type Props = {
  api: ModelSettingsApi;
  onClose(): void;
  onChanged?(): void;
  registerClose(close: ModelSettingsClose | null): void;
};

export function ModelSettingsPanel(props: Props): React.JSX.Element | null {
  const [session, setSession] = useState<ModelSettingsDraft | null>(null);
  const onChanged = useRef(props.onChanged);
  onChanged.current = props.onChanged;
  useEffect(() => {
    const current = new ModelSettingsDraft(props.api, undefined, () => onChanged.current?.());
    setSession(current);
    void current.load();
    return () => current.dispose();
  }, [props.api]);
  return session ? <ModelSettingsForm {...props} session={session} /> : null;
}

const statusLabels: Record<ModelSettingsView["status"], string> = {
  unconfigured: "尚未配置", unverified: "待检测", ready: "已就绪", "storage-error": "安全存储不可用"
};

export function ModelSettingsForm({ session, onClose, registerClose }: Props & { session: ModelSettingsDraft }): React.JSX.Element {
  const state = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  const [closing, setClosing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const afterClose = useRef<(() => void) | undefined>(undefined);
  const closeRef = useRef<ModelSettingsClose>(() => undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  const { saved, draft, operation } = state;
  const busy = operation !== null;
  const locked = operation === "saving" || operation === "deleting" || operation === "loading";
  useEffect(() => {
    if (operation !== "testing") return;
    const startedAt = Date.now();
    setElapsedSeconds(0);
    const timer = window.setInterval(() => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [operation]);
  const provider = saved?.providers.find((item) => item.id === draft?.provider);
  const sameSavedTarget = !!draft && !!saved && draft.provider === saved.provider && draft.baseURL.replace(/\/+$/, "") === saved.baseURL.replace(/\/+$/, "");
  const savedKeyAvailable = saved?.authentication !== "none" && !!saved?.keyHint;
  const endpointChanged = (!sameSavedTarget || saved?.customEndpointConfirmed !== true) && !!draft && !!provider && draft.baseURL.replace(/\/+$/, "") !== provider.baseURL.replace(/\/+$/, "");
  const canSave = !!draft && !!saved && !busy && !!draft.model.trim() && !!draft.baseURL.trim() && (!endpointChanged || draft.customEndpointConfirmed === true);
  const saveHint = busy ? "处理中…" : !draft ? "正在读取配置" : !draft.model.trim() ? "请填写模型 ID" : !draft.baseURL.trim() ? "请填写 Base URL" : endpointChanged && !draft.customEndpointConfirmed ? "请确认服务地址" : "保存当前配置";
  const models = [...state.models];
  if (draft?.model && !models.some((model) => model.id === draft.model)) {
    models.unshift({ id: draft.model, label: `${draft.model}（当前配置）`, supported: false });
  }

  const finishClose = (): void => {
    const continuation = afterClose.current;
    afterClose.current = undefined;
    registerClose(null);
    session.dispose();
    onClose();
    continuation?.();
  };
  closeRef.current = (continuation) => {
    afterClose.current = continuation;
    session.cancelTest();
    if (session.dirty || ["saving", "deleting"].includes(session.snapshot().operation ?? "")) setClosing(true);
    else finishClose();
  };

  useEffect(() => {
    registerClose((continuation) => closeRef.current(continuation));
    heading.current?.focus();
    return () => registerClose(null);
  }, [registerClose, session]);

  return <section className="model-settings" role="dialog" aria-modal="false" aria-labelledby="model-settings-title" onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); closeRef.current(); }
  }}>
    <header className="model-settings-header">
      <h2 id="model-settings-title" ref={heading} tabIndex={-1}>模型与隐私</h2>
      <div className="model-header-actions">
        <button type="button" className="model-primary" title={saveHint} disabled={!canSave} onClick={() => void session.save()}>{operation === "saving" ? "保存中…" : "保存配置"}</button>
        <button type="button" aria-label="关闭模型与隐私" onClick={() => closeRef.current()}>关闭</button>
      </div>
    </header>
    {saved && <p className="model-status" role="status">{session.dirty ? "未保存" : statusLabels[saved.status]}{!session.dirty && saved.message ? ` · ${saved.message}` : ""}</p>}
    {!draft && !state.error && <p role="status">正在读取配置…</p>}
    {draft && saved && <>
      <fieldset disabled={locked}>
        <PreferenceSelect label="模型接口" value={draft.provider} options={saved.providers.map((item) => ({ value: item.id, label: item.id === "openai" ? "OpenAI · Responses" : item.id === "anthropic" ? "Anthropic · Messages" : item.label }))} onChange={(value) => { setDeleting(false); session.selectProvider(value); }} />
        {models.length > 0 && <PreferenceSelect label="模型" value={draft.model} options={models.map((item) => ({ value: item.id, label: item.supported ? item.label : `${item.label} · 尚未适配` }))} onChange={(model) => session.edit({ model })} />}
        <label className="model-field">模型 ID<input value={draft.model} autoComplete="off" spellCheck={false} maxLength={200} onChange={(event) => session.edit({ model: event.target.value })} /></label>
        <label className="model-field">Base URL<input type="url" value={draft.baseURL} autoComplete="off" spellCheck={false} placeholder="https://your-relay.example/v1" onChange={(event) => session.edit({ baseURL: event.target.value, customEndpointConfirmed: false })} /></label>
        {endpointChanged && <label className="model-check"><input type="checkbox" checked={draft.customEndpointConfirmed === true} onChange={(event) => session.edit({ customEndpointConfirmed: event.target.checked })} /><span>允许向此地址发送{draft.authentication === "none" ? "" : "密钥和"}模型请求</span></label>}
        <PreferenceSelect label="认证方式" value={draft.authentication ?? "api-key"} options={[{ value: "api-key", label: "API key" }, { value: "none", label: "无需 API key" }]} onChange={(authentication) => session.edit({ authentication, apiKey: "" })} />
        {draft.authentication === "none" ? (savedKeyAvailable && <p className="model-hint">保存后删除原密钥。</p>) : (
          <label className="model-field">API key<input type="password" value={draft.apiKey ?? ""} autoComplete="new-password" spellCheck={false} maxLength={4096} placeholder={savedKeyAvailable && sameSavedTarget ? `沿用 ${saved.keyHint}` : "输入 API key"} onChange={(event) => session.edit({ apiKey: event.target.value })} /></label>
        )}
        <button type="button" className="model-secondary" disabled={busy} onClick={() => void session.refreshModels()}>{operation === "models" ? "正在刷新…" : "刷新模型"}</button>
      </fieldset>
      <fieldset disabled={locked}>
        <PreferenceSelect label="上下文管理" value={draft.contextMode ?? "classic"} options={[
          { value: "classic", label: "传统压缩" }, { value: "folding", label: "主动折叠" }
        ]} onChange={(contextMode) => session.edit({ contextMode })} />
        <p className="model-hint">{draft.contextMode === "folding"
          ? "输入用量超过 50% 时，Hobbes 可整理已读材料，按需展开原文。达到 90% 时优先折叠，必要时再摘要。整理会增加模型调用和费用。"
          : "输入用量达到 90% 时，Hobbes 会尝试将较早的工具轮次压缩为摘要。"}</p>
      </fieldset>
      <section aria-label="模型检测">
        <label className="model-check"><input type="checkbox" checked={state.confirmed} disabled={busy} onChange={(event) => session.confirm(event.target.checked)} /><span>允许发送测试文本</span></label>
        <div className="model-actions">
          <button type="button" disabled={busy || !state.confirmed || !draft.model.trim() || !draft.baseURL.trim() || (endpointChanged && !draft.customEndpointConfirmed)} onClick={() => void session.testAndSave()}>{operation === "testing" ? `检测中 · ${elapsedSeconds} 秒` : "检测并保存"}</button>
          {operation === "testing" && <button type="button" onClick={() => session.cancelTest()}>取消检测</button>}
        </div>
        {state.test && !state.test.ok && !state.error && <p className="error" role="alert">{state.test.message}</p>}
        {state.test?.ok && !state.test.settings && <p className="model-hint" role="status">检测通过，保存后生效。</p>}
      </section>
      {savedKeyAvailable && <div className="model-key-delete">
        <button type="button" disabled={busy || session.dirty} onClick={() => setDeleting(true)}>删除密钥</button>
        {deleting && <div className="model-confirm"><button type="button" disabled={busy} onClick={() => void session.deleteKey().then((ok) => { if (ok) setDeleting(false); })}>确认删除密钥</button><button type="button" disabled={busy} onClick={() => setDeleting(false)}>保留密钥</button></div>}
      </div>}
    </>}
    {state.error && <p className="error" role="alert">{state.error}</p>}
    {!draft && state.error && <button type="button" disabled={busy} onClick={() => void session.load()}>重新读取配置</button>}
    {state.notice && <p role="status" className="model-hint">{state.notice}</p>}
    {closing && <div className="model-confirm" role="alert"><p>{operation === "deleting" ? "正在删除密钥…" : locked ? "正在保存配置…" : session.dirty ? "关闭前保存修改？" : "配置已保存。"}</p><div className="model-actions">
      {session.dirty ? <button type="button" disabled={!canSave} onClick={() => void session.save().then((ok) => { if (ok) finishClose(); })}>保存并关闭</button> : <button type="button" disabled={busy} onClick={finishClose}>关闭</button>}
      {session.dirty && <button type="button" disabled={locked} onClick={finishClose}>放弃修改</button>}
      <button type="button" disabled={locked} onClick={() => { afterClose.current = undefined; setClosing(false); }}>继续编辑</button>
    </div></div>}
  </section>;
}
