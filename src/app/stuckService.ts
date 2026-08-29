import { randomUUID } from "node:crypto";
import type { AgentCore, AgentSummary } from "../agent/AgentCore";
import { abortError } from "../agent/AgentError";
import { stuckProfile } from "../agent/stuckProfile";
import type { IntentDraft, TextAnchor } from "../domain/annotation";
import { getDocumentText } from "../domain/document";
import type { Store } from "../storage/Store";
import type { StuckDraft, StuckQuestion } from "../shared/stuck";
import type { StuckSaveResult } from "../shared/stuck";
import type { ProjectMemoryCandidate } from "../domain/memory";
import { buildMemoryDigest } from "./projectMemory";

type StuckSession = {
  projectId: string;
  anchor: TextAnchor;
  difficulty: string;
  recognition: string;
  question: string;
  memoryGeneration: number;
  state: "question-ready" | "replying" | "draft-ready";
  draft: { id: string; value: IntentDraft; memoryCandidate: ProjectMemoryCandidate | null } | null;
};

export class StuckService {
  private readonly sessions = new Map<string, StuckSession>();
  private readonly pendingSessionIds = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly agent: AgentCore
  ) {}

  async start(
    input: { documentId: string; from: number; to: number; quote: string; difficulty: string; sessionId?: string },
    signal?: AbortSignal
  ): Promise<StuckQuestion> {
    const sessionId = input.sessionId ?? randomUUID();
    if (this.sessions.has(sessionId) || this.pendingSessionIds.has(sessionId)) throw new Error("Duplicate Stuck session ID");
    this.pendingSessionIds.add(sessionId);
    try {
      const document = this.store.getDocument(input.documentId);
      if (!document) {
        throw new Error("Document not found");
      }
      const anchor: TextAnchor = {
        documentId: document.id,
        revision: document.revision,
        from: input.from,
        to: input.to,
        quote: input.quote.trim()
      };
      if (!getDocumentText(document.content).includes(anchor.quote)) {
        throw new Error("Selection does not match the saved document");
      }
      const memory = this.store.getProjectMemory(document.projectId);
      const result = await this.agent.run(
        stuckProfile,
        { stage: "start", authorDifficulty: input.difficulty.trim(), projectMemory: buildMemoryDigest(memory) },
        { store: this.store, document, anchor },
        { signal, inputRevision: document.revision }
      );
      if (signal?.aborted) throw abortError(signal);
      const currentDocument = this.store.getDocument(document.id);
      if (!currentDocument || currentDocument.revision !== anchor.revision) {
        throw new Error("Document changed while Stuck? was open");
      }
      if (!result.output.question || result.output.done) {
        throw new Error("Stuck task did not return a question");
      }
      this.sessions.set(sessionId, {
        projectId: document.projectId,
        anchor,
        difficulty: input.difficulty.trim(),
        recognition: result.output.recognition,
        question: result.output.question,
        memoryGeneration: memory.generation,
        state: "question-ready",
        draft: null
      });
      return {
        sessionId,
        recognition: result.output.recognition,
        question: result.output.question,
        steps: result.steps,
        tools: result.tools,
        provenance: this.provenance(result.summary),
        usage: result.summary.usage
      };
    } finally {
      this.pendingSessionIds.delete(sessionId);
    }
  }

  async reply(sessionId: string, reply: string, signal?: AbortSignal): Promise<StuckDraft> {
    const session = this.getSession(sessionId);
    if (session.state !== "question-ready") {
      throw new Error(session.state === "replying" ? "A Stuck reply is already being processed" : "Stuck session already has a draft");
    }
    const document = this.store.getDocument(session.anchor.documentId);
    if (!document) {
      throw new Error("Document not found");
    }
    if (document.revision !== session.anchor.revision) {
      throw new Error("Document changed while Stuck? was open");
    }
    session.state = "replying";
    try {
      const result = await this.agent.run(
        stuckProfile,
        {
          stage: "reply",
          authorDifficulty: session.difficulty,
          recognition: session.recognition,
          question: session.question,
          authorReply: reply.trim(),
          projectMemory: buildMemoryDigest(this.store.getProjectMemory(session.projectId))
        },
        { store: this.store, document, anchor: session.anchor },
        { signal, inputRevision: document.revision }
      );
      if (this.sessions.get(sessionId) !== session || session.state !== "replying") {
        throw new Error("Stuck session was closed");
      }
      const currentDocument = this.store.getDocument(session.anchor.documentId);
      if (!currentDocument || currentDocument.revision !== session.anchor.revision) {
        this.sessions.delete(sessionId);
        throw new Error("Document changed while Stuck? was open");
      }
      if (!result.output.intent || !result.output.done) {
        throw new Error("Stuck task did not return an intent draft");
      }
      const draftId = randomUUID();
      const draft: IntentDraft = { text: result.output.intent, anchor: session.anchor };
      const memoryCandidate = this.memoryCandidate(result.output.memoryCandidate, reply, sessionId, session);
      session.draft = { id: draftId, value: draft, memoryCandidate };
      session.state = "draft-ready";
      return {
        sessionId,
        draftId,
        recognition: session.recognition,
        draft,
        memoryCandidate,
        steps: result.steps,
        tools: result.tools,
        provenance: this.provenance(result.summary),
        usage: result.summary.usage
      };
    } catch (cause) {
      if (this.sessions.get(sessionId) === session && session.state === "replying") {
        session.state = "question-ready";
      }
      throw cause;
    }
  }

  save(sessionId: string, draftId: string): StuckSaveResult {
    const session = this.getSession(sessionId);
    if (session.state !== "draft-ready" || !session.draft) {
      throw new Error("No intent draft to save");
    }
    if (session.draft.id !== draftId) throw new Error("Intent draft does not match the displayed draft");
    const document = this.store.getDocument(session.anchor.documentId);
    if (!document || document.revision !== session.anchor.revision) {
      throw new Error("Document changed while Stuck? was open");
    }
    const result = this.store.saveIntentWithMemory(session.projectId, session.draft.value, session.draft.memoryCandidate);
    this.sessions.delete(sessionId);
    return result;
  }

  discard(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  discardAll(): void {
    this.sessions.clear();
    this.pendingSessionIds.clear();
  }

  private getSession(id: string): StuckSession {
    const session = this.sessions.get(id);
    if (!session) {
      throw new Error("Stuck session not found");
    }
    return session;
  }

  private provenance(summary: AgentSummary): StuckQuestion["provenance"] {
    return {
      invocationId: summary.invocationId,
      provider: summary.provider,
      model: summary.model,
      taskVersion: summary.taskVersion,
      promptVersion: summary.promptVersion,
      schemaVersion: summary.schemaVersion,
      finishReason: summary.finishReason,
      inputRevision: summary.inputRevision
    };
  }

  private memoryCandidate(
    candidate: { topicKey: string; kind: "intent" | "constraint" | "open-question"; statement: string; certainty: "confirmed" | "likely" | "tentative"; authorQuote: string } | null,
    authorReply: string,
    sessionId: string,
    session: StuckSession
  ): ProjectMemoryCandidate | null {
    if (!candidate) return null;
    const quote = this.normalizeAuthorText(candidate.authorQuote);
    const statement = this.normalizeAuthorText(candidate.statement);
    const reply = this.normalizeAuthorText(authorReply);
    const topicKey = candidate.topicKey.trim();
    if (!topicKey || quote.length < 8 || statement !== quote || !reply.includes(quote)) return null;
    return {
      topicKey,
      kind: candidate.kind,
      statement: quote,
      certainty: "confirmed",
      authorQuote: quote,
      sourceSessionId: sessionId,
      sourceDocumentId: session.anchor.documentId,
      sourceRevision: session.anchor.revision,
      expectedGeneration: session.memoryGeneration
    };
  }

  private normalizeAuthorText(value: string): string {
    return value.trim().replace(/\s+/g, " ");
  }
}
