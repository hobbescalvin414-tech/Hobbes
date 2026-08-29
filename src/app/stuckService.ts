import { randomUUID } from "node:crypto";
import type { AgentCore, AgentSummary } from "../agent/AgentCore";
import { stuckProfile } from "../agent/stuckProfile";
import type { AuthorIntent, IntentDraft, TextAnchor } from "../domain/annotation";
import { getDocumentText } from "../domain/document";
import type { Store } from "../storage/Store";
import type { StuckDraft, StuckQuestion } from "../shared/stuck";

type StuckSession = {
  projectId: string;
  anchor: TextAnchor;
  draft: IntentDraft | null;
};

export class StuckService {
  private readonly sessions = new Map<string, StuckSession>();

  constructor(
    private readonly store: Store,
    private readonly agent: AgentCore
  ) {}

  async start(
    input: { documentId: string; from: number; to: number; quote: string },
    signal?: AbortSignal
  ): Promise<StuckQuestion> {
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
    const result = await this.agent.run(
      stuckProfile,
      { stage: "start" },
      { store: this.store, document, anchor },
      { signal, inputRevision: document.revision }
    );
    if (!result.output.question || result.output.done) {
      throw new Error("Stuck task did not return a question");
    }
    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      projectId: document.projectId,
      anchor,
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
  }

  async reply(sessionId: string, reply: string, signal?: AbortSignal): Promise<StuckDraft> {
    const session = this.getSession(sessionId);
    const document = this.store.getDocument(session.anchor.documentId);
    if (!document) {
      throw new Error("Document not found");
    }
    if (document.revision !== session.anchor.revision) {
      throw new Error("Document changed while Stuck? was open");
    }
    const result = await this.agent.run(
      stuckProfile,
      { stage: "reply", reply: reply.trim() },
      { store: this.store, document, anchor: session.anchor },
      { signal, inputRevision: document.revision }
    );
    if (!result.output.intent || !result.output.done) {
      throw new Error("Stuck task did not return an intent draft");
    }
    const draft: IntentDraft = { text: result.output.intent, anchor: session.anchor };
    session.draft = draft;
    return {
      sessionId,
      recognition: result.output.recognition,
      draft,
      steps: result.steps,
      tools: result.tools,
      provenance: this.provenance(result.summary),
      usage: result.summary.usage
    };
  }

  save(sessionId: string): AuthorIntent {
    const session = this.getSession(sessionId);
    if (!session.draft) {
      throw new Error("No intent draft to save");
    }
    const document = this.store.getDocument(session.anchor.documentId);
    if (!document || document.revision !== session.anchor.revision) {
      throw new Error("Document changed while Stuck? was open");
    }
    const intent = this.store.saveIntent(session.projectId, session.draft);
    this.sessions.delete(sessionId);
    return intent;
  }

  discard(sessionId: string): void {
    this.sessions.delete(sessionId);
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
}
