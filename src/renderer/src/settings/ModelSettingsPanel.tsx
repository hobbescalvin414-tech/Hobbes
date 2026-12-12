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
  unconfigured: "尚未配置", unverified: "已保存，验证后可巡航", ready: "已就绪", "storage-error": "安全存储不可用"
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
  const saveHint = busy ? "请等待当前操作完成" : !draft ? "正在读取配置" : !draft.model.trim() ? "请填写模型 ID" : !draft.baseURL.trim() ? "请填写 Base URL" : endpointChanged && !draft.customEndpointConfirmed ? "请先确认 Base URL 的信任选项" : "保存当前配置";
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
    <p className="model-settings-intro">本机所有作品共用模型配置。写作和保存无需模型。</p>
    {saved && <p className="model-status" role="status">{session.dirty ? "有未保存的修改" : statusLabels[saved.status]}{!session.dirty && saved.message ? ` · ${saved.message}` : ""}</p>}
    {!draft && !state.error && <p role="status">正在读取配置…</p>}
    {draft && saved && <>
      <fieldset disabled={locked}>
        <PreferenceSelect label="模型接口" value={draft.provider} options={saved.providers.map((item) => ({ value: item.id, label: item.id === "openai" ? "OpenAI · Responses" : item.id === "anthropic" ? "Anthropic · Messages" : item.label }))} onChange={(value) => { setDeleting(false); session.selectProvider(value); }} />
        {models.length > 0 && <PreferenceSelect label="模型" value={draft.model} options={models.map((item) => ({ value: item.id, label: item.supported ? item.label : `${item.label} · 尚未适配` }))} onChange={(model) => session.edit({ model })} />}
        <label className="model-field">模型 ID<input value={draft.model} autoComplete="off" spellCheck={false} maxLength={200} onChange={(event) => session.edit({ model: event.target.value })} /><small>填写官方模型 ID，不支持豆包 ep-… 接入点。</small></label>
        <label className="model-field">Base URL<input type="url" value={draft.baseURL} autoComplete="off" spellCheck={false} placeholder="https://your-relay.example/v1" onChange={(event) => session.edit({ baseURL: event.target.value, customEndpointConfirmed: false })} /><small>填写官方服务或自定义 HTTPS 中转站的根地址，如 https://example.com/v1。</small></label>
        <p className="model-hint">{draft.provider === "openai" ? "中转站需支持 /responses。" : draft.provider === "anthropic" ? "中转站需支持 /messages。" : "中转站需支持 /chat/completions、工具调用和推理。"}</p>
        {endpointChanged && <label className="model-check"><input type="checkbox" checked={draft.customEndpointConfirmed === true} onChange={(event) => session.edit({ customEndpointConfirmed: event.target.checked })} /><span>我信任此地址，同意向它发送 API key 和模型请求。</span></label>}
        <PreferenceSelect label="认证方式" value={draft.authentication ?? "api-key"} options={[{ value: "api-key", label: "API key" }, { value: "none", label: "无需 API key" }]} onChange={(authentication) => session.edit({ authentication, apiKey: "" })} />
        {draft.authentication === "none" ? <p className="model-hint">仅用于免密网关。保存后将删除原密钥，请求不再携带 API key。</p> : <>
        <label className="model-field">API key<input type="password" value={draft.apiKey ?? ""} autoComplete="new-password" spellCheck={false} maxLength={4096} placeholder={savedKeyAvailable && sameSavedTarget ? "留空保留已保存的密钥" : "输入 API key"} onChange={(event) => session.edit({ apiKey: event.target.value })} /></label>
        <p className="model-hint">{sameSavedTarget && savedKeyAvailable ? `已保存 ${saved.keyHint}，输入新密钥可替换。` : "尚未为所选服务商保存密钥。"}</p>
        </>}
        <button type="button" className="model-secondary" disabled={busy} onClick={() => void session.refreshModels()}>{operation === "models" ? "正在刷新…" : "刷新可用模型"}</button>
      </fieldset>
      <section aria-label="模型检测">
        <h3>模型检测</h3>
      <label className="model-check"><input type="checkbox" checked={state.confirmed} disabled={busy} onChange={(event) => session.confirm(event.target.checked)} /><span>允许向服务商发送合成内容，检测连接和工具调用。检测不读取作品，可能产生少量费用。</span></label>
      <div className="model-actions">
        <button type="button" disabled={busy || !state.confirmed || !draft.model.trim() || !draft.baseURL.trim() || (endpointChanged && !draft.customEndpointConfirmed)} onClick={() => void session.testAndSave()}>{operation === "testing" ? "检测中…" : "检测并保存"}</button>
        {operation === "testing" && <button type="button" onClick={() => session.cancelTest()}>取消检测</button>}
      </div>
      <p className="model-hint">“保存配置”不做检测。“检测并保存”通过后启用模型。</p>
      {operation === "testing" && <><p role="status">正在检测模型…</p><p className="model-hint" aria-live="off">已等待 {elapsedSeconds} 秒</p></>}
      {operation === "cancelling" && <p role="status">正在取消检测…</p>}
      {state.test && <div className="model-test-result" role="status"><strong>{state.test.ok ? "模型检测通过" : "模型检测失败"}</strong><p>{state.test.message}</p>{state.test.checks.length > 0 && <ul>{state.test.checks.map((check, index) => <li key={index}>{check}</li>)}</ul>}{state.test.ok && !state.test.settings && <p>点击“保存配置”应用检测结果。</p>}</div>}
      </section>
      <section className="model-privacy" aria-label="数据与费用">
        <h3>数据与费用</h3>
        <p>Hobbes 按需发送本项目的正文、故事信息、批注、Memory、两张图和阅读笔记。模拟读者只看已读到的正文和自己的笔记。</p>
        {provider && <p>{provider.privacy}</p>}
        <p>服务地址 · {draft.baseURL}</p>
        <p>服务商或中转站可能留存输入并计费。密钥仅在本机加密保存。</p>
        <p>新配置从下次调用生效。更换服务商或地址后，需重新确认巡航。</p>
      </section>
      <div className="model-key-delete">
        <button type="button" disabled={busy || session.dirty || !savedKeyAvailable} onClick={() => setDeleting(true)}>删除已保存的密钥</button>
        {session.dirty && <small>请先保存或放弃修改。</small>}
        {deleting && <div className="model-confirm"><p>删除后不能启动新任务，当前任务继续。</p><button type="button" disabled={busy} onClick={() => void session.deleteKey().then((ok) => { if (ok) setDeleting(false); })}>确认删除密钥</button><button type="button" disabled={busy} onClick={() => setDeleting(false)}>保留密钥</button></div>}
      </div>
    </>}
    {state.error && <p className="error" role="alert">{state.error}</p>}
    {!draft && state.error && <button type="button" disabled={busy} onClick={() => void session.load()}>重新读取配置</button>}
    {state.notice && <p role="status" className="model-hint">{state.notice}</p>}
    {closing && <div className="model-confirm" role="alert"><p>{operation === "deleting" ? "正在删除密钥…" : locked ? "正在保存配置…" : session.dirty ? "关闭前保存修改？" : "配置已保存。"}</p><div className="model-actions">
      {session.dirty ? <button type="button" disabled={!canSave} onClick={() => void session.save().then((ok) => { if (ok) finishClose(); })}>保存并关闭</button> : <button type="button" disabled={busy} onClick={finishClose}>关闭</button>}
      {session.dirty && <button type="button" disabled={locked} onClick={finishClose}>放弃修改并关闭</button>}
      <button type="button" disabled={locked} onClick={() => { afterClose.current = undefined; setClosing(false); }}>继续编辑</button>
    </div></div>}
  </section>;
}
