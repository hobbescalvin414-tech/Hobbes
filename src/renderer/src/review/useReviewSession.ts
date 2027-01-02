import type { Passage } from "../../../shared/library";
import type { HobbesPose } from "../../../shared/hobbes";
import { useEffect, useRef, useState } from "react";
import type { ManuscriptMode } from "../../../domain/project";
import type { ReviewReport } from "../../../domain/reviewReport";
import type { ReviewActivityMessage, ReviewResult, ReviewScope, ReviewSource, ReviewStartInput } from "../../../shared/review";
import { presentStuckError } from "../stuck/presentation";

export type ReviewDocument = { id: string; title: string; revision: number };

export type ReviewSessionController = {
  result: ReviewResult | null;
  scope: ReviewScope;
  focus: string;
  feedback: string;
  selectedIds: string[];
  passages: Passage[];
  setPassages(value: Passage[]): void;
  busy: boolean;
  error: string | null;
  activity: string | null;
  pose: HobbesPose | null;
  canStart: boolean;
  sourceChanged: boolean;
  reports: ReviewReport[];
  historyLoading: boolean;
  historyError: string | null;
  saving: boolean;
  setScope(value: ReviewScope): void;
  setFocus(value: string): void;
  setFeedback(value: string): void;
  selectReport(report: ReviewReport): void;
  toggleDocument(id: string): void;
  start(): Promise<void>;
  cancel(): void;
  discard(): void;
  reloadHistory(): Promise<void>;
  saveResult(): Promise<void>;
  removeReport(id: string): Promise<void>;
  sourceHasChanges(source: ReviewSource): boolean;
};

type Options = {
  projectId: string | null;
  manuscriptMode: ManuscriptMode;
  documents: ReviewDocument[];
  currentDocumentId: string | null;
  structureRevision: number;
  storyInfoRevision: number;
  onStart(input: ReviewStartInput, requestId: string, signal: AbortSignal): Promise<ReviewResult>;
  onCancel(requestId: string): Promise<unknown>;
  onList(projectId: string): Promise<ReviewReport[]>;
  onSave(projectId: string, sessionId: string): Promise<ReviewResult>;
  onRemove(projectId: string, id: string): Promise<boolean>;
  subscribeActivity?(listener: (message: ReviewActivityMessage) => void): () => void;
};

export function useReviewSession(options: Options): ReviewSessionController {
  const { projectId, manuscriptMode, documents, currentDocumentId, structureRevision, storyInfoRevision } = options;
  const [result, setResult] = useState<ReviewResult | null>(null);
  const [scope, setScope] = useState<ReviewScope>("full");
  const [focus, setFocus] = useState("");
  const [feedback, setFeedback] = useState("");
  const [passages, setPassages] = useState<Passage[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pose, setPose] = useState<HobbesPose | null>(null);
  const [activity, setActivity] = useState<string | null>(null);
  const [reports, setReports] = useState<ReviewReport[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const historyRequest = useRef(0);
  const projectEpoch = useRef(0);
  const pending = useRef<{ requestId: string; sessionId: string; controller: AbortController } | null>(null);
  const callbacks = useRef(options);
  callbacks.current = options;

  const reloadHistory = async (): Promise<void> => {
    if (!projectId) return;
    const request = ++historyRequest.current;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const history = await options.onList(projectId);
      if (historyRequest.current === request) setReports((previous) => {
        const merged = new Map([...history, ...previous].map((report) => [report.id, report]));
        return [...merged.values()].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      });
    } catch {
      if (historyRequest.current === request) setHistoryError("历史报告读取失败。");
    } finally {
      if (historyRequest.current === request) setHistoryLoading(false);
    }
  };

  const acceptResult = (response: ReviewResult): void => {
    setResult(response);
    if (response.saved && projectId) {
      setReports((previous) => [{
        id: response.sessionId, projectId, title: response.title, content: response.content,
        createdAt: response.createdAt, source: response.source
      }, ...previous.filter((report) => report.id !== response.sessionId)]);
    }
  };

  const stopPending = (): void => {
    const request = pending.current;
    pending.current = null;
    if (request) {
      request.controller.abort();
      void callbacks.current.onCancel(request.requestId).catch(() => undefined);
    }
  };

  useEffect(() => {
    setResult(null);
    setScope("full");
    setFocus("");
    setFeedback("");
    setSelectedIds([]);
    setPassages([]);
    setBusy(false);
    setError(null);
    setActivity(null);
    setPose(null);
    setReports([]);
    setSaving(false);
    setHistoryError(null);
    setHistoryLoading(false);
    void reloadHistory();
    return () => {
      ++historyRequest.current;
      ++projectEpoch.current;
      stopPending();
    };
  }, [projectId]);

  useEffect(() => options.subscribeActivity?.((message) => {
    if (pending.current?.requestId === message.requestId) { setActivity(message.label); setPose(message.pose ?? null); }
  }), [options.subscribeActivity]);

  const effectiveScope = manuscriptMode === "single" ? "full" : scope;
  const documentIds = effectiveScope === "current"
    ? currentDocumentId ? [currentDocumentId] : []
    : effectiveScope === "selected" ? documents.filter((document) => selectedIds.includes(document.id)).map((document) => document.id) : undefined;
  const canStart = Boolean(projectId && documents.length > 0 && (result
    ? result.saved && feedback.trim()
    : effectiveScope === "full" || documentIds?.length));

  const start = async (): Promise<void> => {
    if (!projectId || !canStart || pending.current) return;
    const requestId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const controller = new AbortController();
    pending.current = { requestId, sessionId, controller };
    setBusy(true);
    setError(null);
    setActivity(result ? "正在修订…" : "准备评稿…");
    setPose("thinking");
    try {
      const response = await options.onStart({
        projectId, sessionId,
        ...(passages.length ? { passages } : {}),
        scope: result?.source.scope ?? effectiveScope,
        documentIds: result ? result.source.documents?.map((document) => document.id) : documentIds,
        ...(result ? { revision: { reportId: result.sessionId, feedback: feedback.trim() } } : { focus: focus.trim() })
      }, requestId, controller.signal);
      if (pending.current?.requestId === requestId) {
        acceptResult(response);
        setPassages([]);
        setFeedback("");
      }
    } catch (cause) {
      if (pending.current?.requestId === requestId) setError(presentReviewError(cause));
    } finally {
      if (pending.current?.requestId === requestId) {
        pending.current = null;
        setBusy(false);
        setActivity(null);
        setPose(null);
      }
    }
  };

  const cancel = (): void => {
    stopPending();
    setBusy(false);
    setActivity(null);
    setPose(null);
    setError(null);
  };

  const discard = (): void => {
    cancel();
    if (result && !result.saved) {
      setError("请先保存报告。");
      return;
    }
    setResult(null);
    setFeedback("");
  };

  const selectReport = (report: ReviewReport): void => {
    if (pending.current || result && !result.saved || report.projectId !== projectId) return;
    setResult({ sessionId: report.id, title: report.title, content: report.content, createdAt: report.createdAt, source: report.source, saved: true });
    setFeedback("");
    setError(null);
  };

  const saveResult = async (): Promise<void> => {
    if (!projectId || !result || result.saved || saving) return;
    const epoch = projectEpoch.current;
    setSaving(true);
    setError(null);
    try {
      const saved = await options.onSave(projectId, result.sessionId);
      if (projectEpoch.current === epoch) acceptResult(saved);
    } catch {
      if (projectEpoch.current === epoch) setError("保存失败，请重试。");
    } finally {
      if (projectEpoch.current === epoch) setSaving(false);
    }
  };

  const removeReport = async (id: string): Promise<void> => {
    if (!projectId) return;
    const epoch = projectEpoch.current;
    try {
      await options.onRemove(projectId, id);
      if (projectEpoch.current !== epoch) return;
      ++historyRequest.current;
      setHistoryLoading(false);
      setReports((previous) => previous.filter((report) => report.id !== id));
      setResult((previous) => previous?.sessionId === id ? null : previous);
    } catch {
      if (projectEpoch.current === epoch) setHistoryError("删除报告失败，请重试。");
    }
  };

  const sourceHasChanges = (source: ReviewSource): boolean => (
    source.structureRevision !== undefined && source.structureRevision !== structureRevision ||
    source.storyInfoRevision !== undefined && source.storyInfoRevision !== storyInfoRevision ||
    (source.contextDocuments ?? source.documents ?? []).some((item) => documents.find((document) => document.id === item.id)?.revision !== item.revision)
  );

  return {
    result, passages, setPassages, scope: effectiveScope, focus, feedback, selectedIds, busy, error, activity, pose, canStart,
    sourceChanged: Boolean(result && sourceHasChanges(result.source)),
    reports, historyLoading, historyError, saving, reloadHistory, saveResult, removeReport, sourceHasChanges,
    setScope, setFocus, setFeedback, selectReport,
    toggleDocument(id) { setSelectedIds((previous) => previous.includes(id) ? previous.filter((value) => value !== id) : [...previous, id]); },
    start, cancel, discard
  };
}

export function presentReviewError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : "";
  if (/资料已更新|文学资料不可用/.test(message)) return "文学资料已更新或移除，请重新选择。";
  if (/Review is no longer available/i.test(message)) return "请重新选择历史报告。";
  if (/Choose one current chapter|Choose at least one chapter|Review chapter does not belong/i.test(message)) return "章节已变动，请重新选择评稿范围。";
  if (/recovery|canonical|save failed|flush/i.test(message)) return "请先完成正文保存或恢复。";
  return presentStuckError(cause, "评稿未完成，请重试。");
}
