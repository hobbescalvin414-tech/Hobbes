import { useEffect, useRef, useState } from "react";
import type { StuckActivity, StuckDraft, StuckQuestion, StuckSaveResult } from "../../../shared/stuck";
import type { Selection } from "../editor/Editor";
import { presentStuckError, resolveStuckSessionId } from "./presentation";

export type StuckSessionController = {
  question: StuckQuestion | null;
  draft: StuckDraft | null;
  difficulty: string;
  answer: string;
  busy: boolean;
  error: string | null;
  activity: StuckActivity | null;
  canStart: boolean;
  setDifficulty(value: string): void;
  setAnswer(value: string): void;
  start(): Promise<void>;
  reply(): Promise<void>;
  save(): Promise<void>;
  discard(): void;
};

type Options = {
  projectId: string | null;
  documentId: string | null;
  selection: Selection | null;
  onStart(documentId: string, selection: Selection, difficulty: string, requestId: string, sessionId: string, signal: AbortSignal): Promise<StuckQuestion>;
  onMemoryChanged(): Promise<void>;
  onSaved(result: StuckSaveResult): void;
};

export function useStuckSession({ projectId, documentId, selection, onStart, onMemoryChanged, onSaved }: Options): StuckSessionController {
  const [question, setQuestion] = useState<StuckQuestion | null>(null);
  const [draft, setDraft] = useState<StuckDraft | null>(null);
  const [difficulty, setDifficulty] = useState("");
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activity, setActivity] = useState<StuckActivity | null>(null);
  const session = useRef<string | null>(null);
  const epoch = useRef(0);
  const startController = useRef<AbortController | null>(null);
  const activeRequest = useRef<string | null>(null);
  const activityRequest = useRef<string | null>(null);

  const clearLocal = (): void => {
    setQuestion(null);
    setDraft(null);
    setDifficulty("");
    setAnswer("");
    setBusy(false);
    setError(null);
    setActivity(null);
    activityRequest.current = null;
  };

  const discard = (): void => {
    epoch.current += 1;
    startController.current?.abort();
    startController.current = null;
    if (activeRequest.current) void window.hobbes.cancelStuck({ requestId: activeRequest.current });
    const sessionId = resolveStuckSessionId(draft, question, session.current);
    if (sessionId) void window.hobbes.discardStuck({ sessionId });
    activeRequest.current = null;
    session.current = null;
    clearLocal();
  };

  useEffect(() => {
    clearLocal();
    return () => {
      epoch.current += 1;
      startController.current?.abort();
      startController.current = null;
      if (activeRequest.current) void window.hobbes.cancelStuck({ requestId: activeRequest.current });
      if (session.current) void window.hobbes.discardStuck({ sessionId: session.current });
      activeRequest.current = null;
      session.current = null;
    };
  }, [projectId]);

  useEffect(() => window.hobbes.onStuckActivity((message) => {
    if (message.requestId !== activityRequest.current) return;
    setActivity(message.activity);
    if (!message.activity) activityRequest.current = null;
  }), []);

  const start = async (): Promise<void> => {
    if (!documentId || !selection || !difficulty.trim()) return;
    setBusy(true);
    setActivity(null);
    setError(null);
    const requestId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const controller = new AbortController();
    startController.current = controller;
    activeRequest.current = requestId;
    activityRequest.current = requestId;
    session.current = sessionId;
    try {
      const started = await onStart(documentId, selection, difficulty.trim(), requestId, sessionId, controller.signal);
      if (activeRequest.current === requestId) {
        setQuestion(started);
        void onMemoryChanged().catch(() => undefined);
      }
    } catch (cause) {
      if (activeRequest.current === requestId) {
        void window.hobbes.discardStuck({ sessionId });
        session.current = null;
        setError(presentStuckError(cause, "无法开始交流，请重试。"));
      }
    } finally {
      if (startController.current === controller) startController.current = null;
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
      const nextDraft = await window.hobbes.replyStuck({ sessionId: question.sessionId, requestId, text: answer.trim() });
      if (activeRequest.current === requestId) {
        setDraft(nextDraft);
        void onMemoryChanged().catch(() => undefined);
      }
    } catch (cause) {
      if (activeRequest.current === requestId) setError(presentStuckError(cause, "无法生成文边标注，请重试。"));
    } finally {
      if (activeRequest.current === requestId) {
        activeRequest.current = null;
        setBusy(false);
      }
    }
  };

  const save = async (): Promise<void> => {
    if (!draft || busy) return;
    const saveEpoch = epoch.current;
    setBusy(true);
    setError(null);
    try {
      const result = await window.hobbes.saveStuck({ sessionId: draft.sessionId, draftId: draft.draftId });
      if (epoch.current !== saveEpoch) return;
      session.current = null;
      onSaved(result);
      void onMemoryChanged().catch(() => undefined);
      clearLocal();
    } catch (cause) {
      if (epoch.current !== saveEpoch) return;
      setError(presentStuckError(cause, "无法保存文边标注，请重试。"));
      setBusy(false);
    }
  };

  return {
    question, draft, difficulty, answer, busy, error, activity,
    canStart: Boolean(documentId && selection && difficulty.trim()),
    setDifficulty, setAnswer, start, reply, save, discard
  };
}
