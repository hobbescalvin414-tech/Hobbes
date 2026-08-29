import { useEffect, useRef, useState } from "react";
import type { ProjectMemorySnapshot, ProjectMemoryUpdate } from "../../../domain/memory";
import type { StuckDraft, StuckQuestion } from "../../../shared/stuck";
import type { StuckSaveResult } from "../../../shared/stuck";
import type { Selection } from "../editor/Editor";

type Props = {
  documentId: string;
  selection: Selection | null;
  onStart(selection: Selection, difficulty: string, requestId: string, sessionId: string): Promise<StuckQuestion>;
  onSaved(result: StuckSaveResult): void;
  onMemoryChanged(memory: ProjectMemorySnapshot): void;
};

export function resolveStuckSessionId(
  draft: Pick<StuckDraft, "sessionId"> | null,
  question: Pick<StuckQuestion, "sessionId"> | null,
  pending: string | null
): string | null {
  return draft?.sessionId ?? question?.sessionId ?? pending;
}

export function StuckPanel({ documentId, selection, onStart, onSaved, onMemoryChanged }: Props): React.JSX.Element {
  const [question, setQuestion] = useState<StuckQuestion | null>(null);
  const [draft, setDraft] = useState<StuckDraft | null>(null);
  const [difficulty, setDifficulty] = useState("");
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [memoryUpdate, setMemoryUpdate] = useState<ProjectMemoryUpdate | null>(null);
  const session = useRef<string | null>(null);
  const activeRequest = useRef<string | null>(null);

  useEffect(() => {
    setQuestion(null);
    setDraft(null);
    setDifficulty("");
    setAnswer("");
    setError(null);
    return () => {
      if (activeRequest.current) {
        void window.hobbes.cancelStuck({ requestId: activeRequest.current });
        activeRequest.current = null;
      }
      if (session.current) {
        void window.hobbes.discardStuck({ sessionId: session.current });
        session.current = null;
      }
    };
  }, [documentId]);

  const start = async (): Promise<void> => {
    if (!selection || !difficulty.trim()) return;
    setBusy(true);
    setError(null);
    const requestId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    activeRequest.current = requestId;
    session.current = sessionId;
    try {
      const started = await onStart(selection, difficulty.trim(), requestId, sessionId);
      if (activeRequest.current !== requestId) return;
      setQuestion(started);
    } catch (cause) {
      if (activeRequest.current === requestId) {
        void window.hobbes.discardStuck({ sessionId });
        session.current = null;
        setError(cause instanceof Error ? cause.message : "无法启动 Stuck? 任务");
      }
    } finally {
      if (activeRequest.current === requestId) {
        activeRequest.current = null;
        setBusy(false);
      }
    }
  };

  const reply = async (): Promise<void> => {
    if (!question || !answer.trim()) return;
    setBusy(true);
    setError(null);
    const requestId = crypto.randomUUID();
    activeRequest.current = requestId;
    try {
      const nextDraft = await window.hobbes.replyStuck({ sessionId: question.sessionId, requestId, text: answer });
      if (activeRequest.current === requestId) setDraft(nextDraft);
    } catch (cause) {
      if (activeRequest.current === requestId) {
        setError(cause instanceof Error ? cause.message : "无法生成意图草稿");
      }
    } finally {
      if (activeRequest.current === requestId) {
        activeRequest.current = null;
        setBusy(false);
      }
    }
  };

  const save = async (): Promise<void> => {
    if (!draft) return;
    setBusy(true);
    try {
      const result = await window.hobbes.saveStuck({ sessionId: draft.sessionId, draftId: draft.draftId });
      onSaved(result);
      setMemoryUpdate(result.memoryUpdate ?? null);
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法保存作者意图");
    } finally {
      setBusy(false);
    }
  };

  const close = (): void => {
    if (activeRequest.current) {
      void window.hobbes.cancelStuck({ requestId: activeRequest.current });
      activeRequest.current = null;
    }
    const sessionId = resolveStuckSessionId(draft, question, session.current);
    if (sessionId) {
      void window.hobbes.discardStuck({ sessionId });
    }
    session.current = null;
    setQuestion(null);
    setDraft(null);
    setDifficulty("");
    setAnswer("");
    setBusy(false);
    setError(null);
  };

  if (!question) {
    return (
      <section className="stuck-panel quiet-panel">
        {memoryUpdate && (
          <p className="memory-notice">
            Hobbes 更新了项目理解。
            <button className="text-button" onClick={() => void window.hobbes.undoMemory({
              projectId: memoryUpdate.item.projectId,
              id: memoryUpdate.item.id
            }).then((memory) => {
              onMemoryChanged(memory);
              setMemoryUpdate(null);
            }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "无法撤销项目理解"))}>撤销</button>
          </p>
        )}
        <p>选择一段正文，告诉 Hobbes 你卡在哪里。</p>
        <textarea
          value={difficulty}
          onChange={(event) => setDifficulty(event.target.value)}
          placeholder="例如：我知道这两个场景要连起来，但过渡总像在交代背景。"
          rows={4}
          disabled={busy}
        />
        <p className="privacy-note">
          继续后，所选正文、附近上下文、这段描述、项目理解摘要，以及模型按需读取的本章正文、作者批注和更多项目理解可能发送给已配置的模型服务。
        </p>
        <div className="actions">
          {busy && <button className="secondary" onClick={close}>取消</button>}
          <button disabled={!selection || !difficulty.trim() || busy} onClick={() => void start()}>
            {busy ? "正在阅读…" : "Stuck?"}
          </button>
        </div>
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
            <button className="secondary" onClick={close}>{busy ? "取消" : "放弃"}</button>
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
      <p className="trace">
        模型 {(draft?.provenance ?? question.provenance).model} · Provider 请求 {(draft?.usage ?? question.usage).providerRequests} 次 ·
        Agent 循环调用 {(draft?.usage ?? question.usage).loopCalls} 次 · 内部步骤 {draft?.steps ?? question.steps} ·
        工具调用 {(draft?.tools ?? question.tools).join("、") || "无"}
      </p>
      {error && <p className="error">{error}</p>}
    </section>
  );
}
