import { useEffect, useRef, useState } from "react";
import type { AuthorIntent } from "../../../domain/annotation";
import type { StuckDraft, StuckQuestion } from "../../../shared/stuck";
import type { Selection } from "../editor/Editor";

type Props = {
  documentId: string;
  selection: Selection | null;
  onStart(selection: Selection): Promise<StuckQuestion>;
  onSaved(intent: AuthorIntent): void;
};

export function StuckPanel({ documentId, selection, onStart, onSaved }: Props): React.JSX.Element {
  const [question, setQuestion] = useState<StuckQuestion | null>(null);
  const [draft, setDraft] = useState<StuckDraft | null>(null);
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const session = useRef<string | null>(null);

  useEffect(() => {
    setQuestion(null);
    setDraft(null);
    setAnswer("");
    setError(null);
    return () => {
      if (session.current) {
        void window.hobbes.discardStuck({ sessionId: session.current });
        session.current = null;
      }
    };
  }, [documentId]);

  const start = async (): Promise<void> => {
    if (!selection) return;
    setBusy(true);
    setError(null);
    try {
      const started = await onStart(selection);
      session.current = started.sessionId;
      setQuestion(started);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法启动 Stuck? 任务");
    } finally {
      setBusy(false);
    }
  };

  const reply = async (): Promise<void> => {
    if (!question || !answer.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setDraft(await window.hobbes.replyStuck({ sessionId: question.sessionId, text: answer }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法生成意图草稿");
    } finally {
      setBusy(false);
    }
  };

  const save = async (): Promise<void> => {
    if (!draft) return;
    setBusy(true);
    try {
      const intent = await window.hobbes.saveStuck({ sessionId: draft.sessionId });
      onSaved(intent);
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法保存作者意图");
    } finally {
      setBusy(false);
    }
  };

  const close = (): void => {
    const sessionId = draft?.sessionId ?? question?.sessionId;
    if (sessionId) {
      void window.hobbes.discardStuck({ sessionId });
    }
    session.current = null;
    setQuestion(null);
    setDraft(null);
    setAnswer("");
    setError(null);
  };

  if (!question) {
    return (
      <section className="stuck-panel quiet-panel">
        <p>选择一段正文，在需要聚焦时再邀请 Hobbes。</p>
        <button disabled={!selection || busy} onClick={() => void start()}>
          {busy ? "正在阅读…" : "Stuck?"}
        </button>
        {error && <p className="error">{error}</p>}
      </section>
    );
  }

  return (
    <section className="stuck-panel">
      <p className="recognition">{draft?.recognition ?? question.recognition}</p>
      {!draft ? (
        <>
          <p className="question">{question.question}</p>
          <textarea
            autoFocus
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            placeholder="用自己的话回答…"
            rows={4}
          />
          <div className="actions">
            <button className="secondary" onClick={close}>放弃</button>
            <button disabled={!answer.trim() || busy} onClick={() => void reply()}>
              {busy ? "整理中…" : "继续"}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="label">候选作者意图</p>
          <p className="intent-draft">{draft.draft.text}</p>
          <div className="actions">
            <button className="secondary" onClick={close}>放弃</button>
            <button disabled={busy} onClick={() => void save()}>{busy ? "保存中…" : "保存意图"}</button>
          </div>
        </>
      )}
      <p className="trace">内部步骤 {draft?.steps ?? question.steps} · 只读工具 {(draft?.tools ?? question.tools).join("、")}</p>
      {error && <p className="error">{error}</p>}
    </section>
  );
}
