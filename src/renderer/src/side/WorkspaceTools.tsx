import type { CruiseMode } from "../../../domain/cruise";
import type { EditorPreferences } from "../../../domain/preferences";
import { graphKinds } from "../../../shared/story";
import { PreferenceSelect } from "../writing/PreferenceSelect";
import type { StorySession } from "../story/useStorySession";
import { titles, type SidebarTab } from "./RightSidebar";

export function WorkspaceTools({ onSelect, onStory, onExport, onTrash, onDeveloper, onModelSettings, developerAvailable, preferences, onPreferenceChange, cruiseMode, onCruiseMode, onCruiseInterval, onQuit, closing, story }: {
  story: StorySession;
  onSelect(tab: SidebarTab): void;
  onStory(): void;
  onExport(): void;
  onTrash(): void;
  onDeveloper(): void;
  onModelSettings(): void;
  developerAvailable: boolean;
  preferences: EditorPreferences;
  onPreferenceChange(value: EditorPreferences): void;
  cruiseMode: CruiseMode;
  onCruiseMode(mode: CruiseMode): void;
  onCruiseInterval(): void;
  onQuit(): void;
  closing: boolean;
}): React.JSX.Element {
  const settings = story.data?.settings;
  return <div className="workspace-tools">
    <section aria-label="和 Hobbes 互动">
      <h2>和 Hobbes</h2>
      <button onClick={() => onSelect("hobbes")}><span>卡住了？</span><small>从眼前这段文字聊起</small></button>
      <button onClick={() => onSelect("reader")}><span>模拟读者</span><small>看看初读时的感受和猜测</small></button>
      <button onClick={() => onSelect("review")}><span>评稿</span><small>听Hobbes谈谈作品面对的问题</small></button>
    </section>
    <section aria-label="作品工具">
      <h2>作品</h2>
      <button onClick={onStory}>故事信息</button>
      <button onClick={() => onSelect("annotations")}>作者批注</button>
      {graphKinds.map((kind) => <button key={kind} onClick={() => onSelect(kind)}>{titles[kind]}</button>)}
      <button onClick={() => onSelect("memory")}>Hobbes 的 Memory</button>
      <button onClick={onExport}>导出稿件</button>
      <button onClick={onTrash}>废稿箱</button>
    </section>
    <section aria-label="唤醒 Hobbes">
      <h2>陪伴</h2>
      <div className="cruise-controls">
        <button className="cruise-switch" role="switch" aria-label="唤醒 Hobbes" aria-checked={cruiseMode === "quiet"} onClick={() => onCruiseMode(cruiseMode === "quiet" ? "off" : "quiet")}>
          <span>唤醒 Hobbes</span><span className="switch-track" aria-hidden="true"><span /></span>
        </button>
        <button className="cruise-clock" aria-label="设置阅读间隔" title="设置阅读间隔" onClick={onCruiseInterval}>◷</button>
      </div>
      {cruiseMode === "quiet" && settings && <div className="graph-switches">
        {graphKinds.map((kind) => (
          <button key={kind} className="cruise-switch" role="switch" aria-checked={settings[kind]}
            onClick={() => void story.toggle(kind, !settings[kind])}>
            自动维护{titles[kind]}<span className="switch-track" aria-hidden="true"><span /></span>
          </button>
        ))}
        {graphKinds.some((kind) => !story.data?.graphs[kind]) && <small>首次生成会通读全文，费用较高。</small>}
      </div>}
    </section>
    <details>
      <summary>阅读与排版</summary>
      <div className="workspace-preferences">
        <PreferenceSelect label="字体" value={preferences.font} options={[{ value: "serif", label: "华文中宋" }, { value: "system", label: "系统" }]} onChange={(font) => onPreferenceChange({ ...preferences, font })} />
        <PreferenceSelect label="字号" value={preferences.fontSize} options={[{ value: "small", label: "小" }, { value: "standard", label: "标准" }, { value: "large", label: "大" }]} onChange={(fontSize) => onPreferenceChange({ ...preferences, fontSize })} />
        <PreferenceSelect label="行距" value={preferences.lineHeight} options={[{ value: "compact", label: "紧凑" }, { value: "comfortable", label: "舒适" }, { value: "loose", label: "宽松" }]} onChange={(lineHeight) => onPreferenceChange({ ...preferences, lineHeight })} />
        <PreferenceSelect label="版心" value={preferences.width} options={[{ value: "narrow", label: "窄" }, { value: "standard", label: "标准" }, { value: "wide", label: "宽" }]} onChange={(width) => onPreferenceChange({ ...preferences, width })} />
      </div>
    </details>
    <section aria-label="设备设置"><button onClick={onModelSettings}>模型与隐私</button></section>
    <section className="workspace-exit"><button disabled={closing} onClick={onQuit}>{closing ? "正在保存…" : "保存并退出"}</button></section>
    {developerAvailable && <button className="workspace-developer" onClick={onDeveloper}>开发者日志</button>}
  </div>;
}
