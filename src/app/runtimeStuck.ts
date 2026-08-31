import { randomUUID } from "node:crypto";
import type { TagDraft, TextAnchor } from "../domain/annotation";
import { getDocumentText } from "../domain/document";
import { normalizeManuscriptWhitespace } from "../domain/manuscript";
import {
  stuckNoteTask,
  stuckQuestionTask,
  type StuckNoteTaskInput,
  type StuckQuestionTaskInput
} from "../runtime/stuckTasks";
import type { AgentRuntime } from "../runtime/runtime";
import type { RuntimeActivityEvent, RuntimeHandle, RuntimeOutcome } from "../runtime/types";
import type { StuckDraft, StuckQuestion, StuckSaveResult } from "../shared/stuck";
import type { Store } from "../storage/Store";
import type { ProjectData } from "../domain/project";

type StuckSession = {
  projectId: string;
  anchor: TextAnchor;
  difficulty: string;
  recognition: string;
  question: string;
  state: "question-ready" | "replying" | "draft-ready";
  draft: { id: string; value: TagDraft } | null;
  snapshot: ProjectData;
};

export class RuntimeStuckService {
  private readonly sessions = new Map<string, StuckSession>();
  private readonly pendingSessionIds = new Set<string>();
  private readonly active = new Map<string, RuntimeHandle<unknown>>();

  constructor(
    private readonly store: Store,
    private readonly runtime: AgentRuntime
  ) {}

  async start(
    input: { documentId: string; from: number; to: number; quote: string; difficulty: string; sessionId?: string },
    signal?: AbortSignal,
    onActivity?: (event: RuntimeActivityEvent) => void
  ): Promise<StuckQuestion> {
    const sessionId = input.sessionId ?? randomUUID();
    if (this.sessions.has(sessionId) || this.pendingSessionIds.has(sessionId)) throw new Error("Duplicate Stuck session ID");
    this.pendingSessionIds.add(sessionId);
    try {
      const document = this.store.getDocument(input.documentId);
      if (!document) throw new Error("Document not found");
      const difficulty = input.difficulty.trim();
      const anchor: TextAnchor = {
        documentId: document.id,
        revision: document.revision,
        from: input.from,
        to: input.to,
        quote: input.quote
      };
      if (!difficulty) throw new Error("Difficulty is required");
      if (!anchor.quote.trim() || !normalizeManuscriptWhitespace(getDocumentText(document.content)).includes(normalizeManuscriptWhitespace(anchor.quote))) {
        throw new Error("Selection does not match the saved document");
      }
      const snapshot = this.store.getProject(document.projectId);
      const taskInput: StuckQuestionTaskInput = {
        difficulty,
        selectedText: anchor.quote,
        nearbyText: "",
        anchor
      };
      const handle = this.runtime.start(stuckQuestionTask, taskInput, {
        projectId: document.projectId,
        currentDocumentId: document.id,
        currentDocumentRevision: document.revision,
        structureRevision: snapshot.project.structureRevision,
        snapshot
      });
      this.active.set(sessionId, handle);
      const outcome = await waitFor(handle, signal, onActivity);
      const currentDocument = this.store.getDocument(document.id);
      if (!currentDocument || currentDocument.revision !== anchor.revision) {
        throw new Error("Document changed while Stuck? was open");
      }
      this.sessions.set(sessionId, {
        projectId: document.projectId,
        anchor,
        difficulty,
        recognition: outcome.value.recognition,
        question: outcome.value.question,
        state: "question-ready",
        draft: null,
        snapshot
      });
      return {
        sessionId,
        recognition: outcome.value.recognition,
        question: outcome.value.question
      };
    } finally {
      this.active.delete(sessionId);
      this.pendingSessionIds.delete(sessionId);
    }
  }

  async reply(sessionId: string, answer: string, signal?: AbortSignal, onActivity?: (event: RuntimeActivityEvent) => void): Promise<StuckDraft> {
    const session = this.getSession(sessionId);
    if (session.state !== "question-ready") {
      throw new Error(session.state === "replying" ? "A Stuck reply is already being processed" : "Stuck session already has a draft");
    }
    const document = this.store.getDocument(session.anchor.documentId);
    if (!document) throw new Error("Document not found");
    if (document.revision !== session.anchor.revision) throw new Error("Document changed while Stuck? was open");
    const authorAnswer = answer.trim();
    if (!authorAnswer) throw new Error("Author answer is required");
    session.state = "replying";
    try {
      const taskInput: StuckNoteTaskInput = {
        difficulty: session.difficulty,
        selectedText: session.anchor.quote,
        nearbyText: "",
        recognition: session.recognition,
        question: session.question,
        authorAnswer,
        anchor: session.anchor
      };
      const handle = this.runtime.start(stuckNoteTask, taskInput, {
        projectId: session.projectId,
        currentDocumentId: document.id,
        currentDocumentRevision: document.revision,
        structureRevision: session.snapshot.project.structureRevision,
        snapshot: session.snapshot
      });
      this.active.set(sessionId, handle);
      const outcome = await waitFor(handle, signal, onActivity);
      if (this.sessions.get(sessionId) !== session || session.state !== "replying") {
        throw new Error("Stuck session was closed");
      }
      const currentDocument = this.store.getDocument(document.id);
      if (!currentDocument || currentDocument.revision !== session.anchor.revision) {
        this.sessions.delete(sessionId);
        throw new Error("Document changed while Stuck? was open");
      }
      const draftId = randomUUID();
      const draft: TagDraft = { text: outcome.value.note, anchor: session.anchor };
      session.draft = { id: draftId, value: draft };
      session.state = "draft-ready";
      return {
        sessionId,
        draftId,
        recognition: session.recognition,
        draft
      };
    } catch (cause) {
      if (this.sessions.get(sessionId) === session && session.state === "replying") session.state = "question-ready";
      throw cause;
    } finally {
      this.active.delete(sessionId);
    }
  }

  save(sessionId: string, draftId: string): StuckSaveResult {
    const session = this.getSession(sessionId);
    if (session.state !== "draft-ready" || !session.draft) throw new Error("No marginal note draft to save");
    if (session.draft.id !== draftId) throw new Error("Marginal note draft does not match the displayed draft");
    const document = this.store.getDocument(session.anchor.documentId);
    if (!document || document.revision !== session.anchor.revision) throw new Error("Document changed while Stuck? was open");
    const annotation = this.store.saveTag(session.projectId, session.draft.value);
    const memory = this.store.getProjectMemory(session.projectId);
    this.sessions.delete(sessionId);
    return { annotation, memory };
  }

  discard(sessionId: string): void {
    this.active.get(sessionId)?.cancel("Stuck session was discarded");
    this.active.delete(sessionId);
    this.sessions.delete(sessionId);
    this.pendingSessionIds.delete(sessionId);
  }

  discardAll(): void {
    for (const handle of this.active.values()) handle.cancel("Stuck sessions were closed");
    this.active.clear();
    this.sessions.clear();
    this.pendingSessionIds.clear();
  }

  private getSession(sessionId: string): StuckSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Stuck session not found");
    return session;
  }
}

async function waitFor<Result>(handle: RuntimeHandle<Result>, signal?: AbortSignal, onActivity?: (event: RuntimeActivityEvent) => void): Promise<RuntimeOutcome<Result>> {
  const cancel = (): void => handle.cancel(signal?.reason instanceof Error ? signal.reason.message : "Invocation cancelled");
  const unsubscribe = onActivity ? handle.subscribe(onActivity) : () => undefined;
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await handle.result;
  } finally {
    unsubscribe();
    signal?.removeEventListener("abort", cancel);
  }
}
