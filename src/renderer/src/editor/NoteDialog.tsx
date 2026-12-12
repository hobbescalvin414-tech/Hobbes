import { useLayoutEffect, useRef, useState } from "react";
import "../side/annotations.css";

export function NoteDialog({ quote, initial, onSave, onClose }: {
  quote: string;
  initial?: string;
  onSave(text: string): Promise<void>;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState(initial ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useLayoutEffect(() => { dialog.current?.showModal(); }, []);

  const save = async () => {
    if (busy || !text.trim()) return;
    setBusy(true);
    setError(false);
    try {
      await onSave(text.trim());
      dialog.current?.close();
    } catch {
      setError(true);
      setBusy(false);
    }
  };

  return <dialog ref={dialog} className="edit-annotation" aria-label={initial ? "编辑批注" : "添加批注"}
    onCancel={(event) => { if (busy) event.preventDefault(); }} onClose={onClose}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing) return;
      if (event.ctrlKey && (event.key === "Enter" || event.code === "KeyS")) {
        event.preventDefault();
        void save();
      }
    }}>
    <p>“{quote}”</p>
    <textarea placeholder="写下批注…" aria-label="批注内容" autoFocus rows={5} maxLength={20000} value={text} disabled={busy}
      onChange={(event) => setText(event.target.value)} />
    {error && <div className="error" role="alert">批注保存失败，请重试。</div>}
    <div className="actions">
      <button disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
      <button disabled={busy || !text.trim()} title="保存批注 (Ctrl + Enter)" onClick={() => void save()}>保存</button>
    </div>
  </dialog>;
}
