import { useEffect, useRef, useState } from "react";
import type { ProjectMemorySnapshot, ProjectMemoryUpdate } from "../../../domain/memory";
import type { StuckActivity, StuckDraft, StuckQuestion } from "../../../shared/stuck";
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

export function presentStuckError(cause: unknown, fallback: string): string {
  const message = cause instanceof Error ? cause.message : "";
  if (/cancelled|canceled/i.test(message)) return "任务已取消。";
  if (/deadline|timed? out|timeout/i.test(message)) return "模型响应超时，请重试。";
  if (/rate.?limit|too many requests/i.test(message)) return "模型服务繁忙，请稍后重试。";
  if (/api key|authentication|unauthorized|forbidden/i.test(message)) return "模型配置不可用，请检查 API Key。";
  if (/config (?:not found|has invalid fields|permissions are too broad)|could not load the local model configuration/i.test(message)) {
    return "模型配置不可用，请检查本机配置文件。";
  }
  if (/document changed|revision conflict/i.test(message)) return "正文已发生变化，请重新选择文本后再试。";
  if (/step limit|tool call limit|valid task result|task schema|bounded exploration|invalid tool input/i.test(message)) {
    return "模型没有按预期完成整理，请重试。";
  }
  if (/could not reach|network|temporarily failed/i.test(message)) return "暂时无法连接模型服务，请稍后重试。";
  return fallback;
}

export function StuckPanel({ documentId, selection, onStart, onSaved, onMemoryChanged }: Props): React.JSX.Element {
  const [question, setQuestion] = useState<StuckQuestion | null>(null);
  const [draft, setDraft] = useState<StuckDraft | null>(null);
  const [difficulty, setDifficulty] = useState("");
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [memoryUpdate, setMemoryUpdate] = useState<ProjectMemoryUpdate | null>(null);
  const [activity, setActivity] = useState<StuckActivity | null>(null);
  const session = useRef<string | null>(null);
  const activeRequest = useRef<string | null>(null);
  const activityRequest = useRef<string | null>(null);

  useEffect(() => {
    setQuestion(null);
    setDraft(null);
    setDifficulty("");
    setAnswer("");
    setError(null);
    setActivity(null);
    activityRequest.current = null;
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

  useEffect(() => window.hobbes.onStuckActivity((message) => {
    if (message.requestId !== activityRequest.current) return;
    setActivity(message.activity);
    if (!message.activity) activityRequest.current = null;
  }), []);

  const start = async (): Promise<void> => {
    if (!selection || !difficulty.trim()) return;
    setBusy(true);
    setActivity(null);
    setError(null);
    const requestId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    activeRequest.current = requestId;
    activityRequest.current = requestId;
    session.current = sessionId;
    try {
      const started = await onStart(selection, difficulty.trim(), requestId, sessionId);
      if (activeRequest.current !== requestId) return;
      setQuestion(started);
    } catch (cause) {
      if (activeRequest.current === requestId) {
        void window.hobbes.discardStuck({ sessionId });
        session.current = null;
        setError(presentStuckError(cause, "无法启动 Stuck?，请重试。"));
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
    setActivity(null);
    setError(null);
    const requestId = crypto.randomUUID();
    activeRequest.current = requestId;
    activityRequest.current = requestId;
    try {
      const nextDraft = await window.hobbes.replyStuck({ sessionId: question.sessionId, requestId, text: answer });
      if (activeRequest.current === requestId) setDraft(nextDraft);
    } catch (cause) {
      if (activeRequest.current === requestId) {
        setError(presentStuckError(cause, "无法生成文边标注，请重试。"));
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
      setError(presentStuckError(cause, "无法保存文边标注，请重试。"));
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
    setActivity(null);
    activityRequest.current = null;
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
            }).catch((cause: unknown) => setError(presentStuckError(cause, "无法撤销项目理解，请重试。")))}>撤销</button>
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
        {activity && <p className="activity" role="status">{activity.label}</p>}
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
          {activity && <p className="activity" role="status">{activity.label}</p>}
        </>
      ) : (
        <>
          <p className="label">候选文边标注</p>
          <p className="note-draft">{draft.draft.text}</p>
          <div className="actions">
            <button className="secondary" onClick={close}>放弃</button>
            <button disabled={busy} onClick={() => void save()}>{busy ? "保存中…" : "保存标注"}</button>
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
