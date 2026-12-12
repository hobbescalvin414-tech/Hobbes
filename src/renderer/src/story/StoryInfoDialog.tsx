import { useEffect, useRef, useState } from "react";
import type { StoryInfo } from "../../../domain/storyInfo";

export function StoryInfoDialog({ value, onClose, onSave, onDirtyChange }: {
  value: StoryInfo;
  onClose(): void;
  onSave(title: string, description: string): Promise<StoryInfo>;
  onDirtyChange(dirty: boolean): void;
}): React.JSX.Element {
  const [title, setTitle] = useState(value.title);
  const [description, setDescription] = useState(value.description);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const latest = useRef({ title, description });
  latest.current = { title, description };
  const dirty = title !== value.title || description !== value.description;
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  return <div className="story-overlay"><section className="story-info" role="dialog" aria-label="故事信息"><header><h2>故事信息</h2><button data-dismiss disabled={saving} onClick={() => confirmClose ? setConfirmClose(false) : dirty ? setConfirmClose(true) : onClose()}>关闭</button></header>
    <label>小说标题<input value={title} maxLength={200} onChange={(event) => { latest.current.title = event.target.value; setTitle(event.target.value); }} /></label>
    <label>整体说明<textarea value={description} maxLength={200_000} rows={12} onChange={(event) => { latest.current.description = event.target.value; setDescription(event.target.value); }} /></label>
    <p className="story-hint">写下背景、人物或创作意图。</p>
    {error && <p className="error">{error}</p>}
    {confirmClose && <div className="discard-check"><span>放弃未保存的修改？</span><button disabled={saving} onClick={onClose}>放弃</button><button disabled={saving} onClick={() => setConfirmClose(false)}>继续编辑</button></div>}
    <div className="actions"><button data-save disabled={saving || !dirty} onClick={() => { setSaving(true); setError(null); void onSave(title, description).then(() => {
      if (mounted.current && latest.current.title === title && latest.current.description === description) onClose();
    }).catch((cause) => setError(message(cause, "无法保存故事信息"))).finally(() => setSaving(false)); }}>{saving ? "保存中" : "保存"}</button></div>
  </section></div>;
}

function message(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}
