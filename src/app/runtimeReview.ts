import type { Library } from "./library";
import { reviewLibrary, withLibrary } from "../runtime/libraryTools";
import { orderedDocuments } from "../domain/project";
import { randomUUID } from "node:crypto";
import { reviewTask } from "../runtime/reviewTask";
import type { AgentRuntime } from "../runtime/runtime";
import type { RuntimeActivityEvent, RuntimeHandle } from "../runtime/types";
import type { ReviewResult, ReviewStartInput } from "../shared/review";
import type { Store } from "../storage/Store";
import type { MemoryService } from "./memory/MemoryService";
import type { ReviewReport } from "../domain/reviewReport";

export class RuntimeReviewService {
  private readonly active = new Map<string, RuntimeHandle<unknown>>();
  private readonly unsaved = new Map<string, ReviewReport>();

  constructor(
    private readonly store: Store,
    private readonly runtime: Pick<AgentRuntime, "start">,
    private readonly memory?: MemoryService,
    private readonly library?: Library
  ) {}

  async start(
    input: ReviewStartInput,
    signal?: AbortSignal,
    onActivity?: (event: RuntimeActivityEvent) => void
  ): Promise<ReviewResult> {
    if (signal?.aborted) throw new Error("Review cancelled");
    const sessionId = input.sessionId ?? randomUUID();
    if (this.active.has(sessionId) || this.unsaved.has(sessionId) || this.store.getReviewReport(input.projectId, sessionId)) throw new Error("Duplicate review session ID");
    const previous = input.revision ? this.store.getReviewReport(input.projectId, input.revision.reportId) : null;
    if (input.revision && !previous) throw new Error("Review is no longer available");
    if (input.revision && !input.revision.feedback.trim()) throw new Error("Review feedback is required");
    // A revision stays with the report's target, even after navigation changes the current chapter.
    const scope = previous?.source.scope ?? input.scope;
    const documentIds = previous ? previous.source.documents?.map((document) => document.id) : input.documentIds;
    const snapshot = structuredClone(this.store.getProject(input.projectId));
    const ordered = orderedDocuments(snapshot);
    const requested = new Set(scope === "full" ? [] : documentIds ?? []);
    if (scope !== "full" && snapshot.project.manuscriptMode !== "chapters") throw new Error("Chapter review requires chapter mode");
    if (scope === "current" && requested.size !== 1) throw new Error("Choose one current chapter");
    if (scope === "selected" && requested.size === 0) throw new Error("Choose at least one chapter");
    if ([...requested].some((id) => !ordered.some((document) => document.id === id))) throw new Error("Review chapter does not belong to this project");
    const documents = scope === "full" ? ordered : ordered.filter((document) => requested.has(document.id));
    if (documents.length === 0) throw new Error("No manuscript to review");
    if (this.store.recoveryDocumentIds(input.projectId).length) {
      throw new Error("Resolve manuscript recovery before starting review");
    }
    const targetDocuments = documents.map(({ id, title, revision }) => ({ id, title, revision }));
    const source: ReviewResult["source"] = {
      capturedAt: new Date().toISOString(),
      scope,
      structureRevision: snapshot.project.structureRevision,
      storyInfoRevision: snapshot.storyInfo.revision,
      memoryGeneration: snapshot.memory.generation,
      documents: targetDocuments,
      contextDocuments: ordered.map(({ id, revision }) => ({ id, revision }))
    };
    if (input.passages?.length && !this.library) throw new Error("文学资料不可用。");
    const literature = this.library && reviewLibrary(this.library, input.projectId, documents.map(d => d.id), input.passages ?? []);
    const task = literature ? withLibrary(reviewTask, literature) : reviewTask;
    const handle = this.runtime.start(task, {
      ...(literature?.passages.length ? { passages: literature.passages } : {}),
      scope,
      documents: targetDocuments,
      focus: previous ? "" : input.focus?.trim() ?? "",
      ...(previous && input.revision ? { revision: {
        feedback: input.revision.feedback.trim(),
        report: { title: previous.title, content: previous.content, source: previous.source }
      } } : {})
    }, {
      projectId: input.projectId,
      currentDocumentId: documents[0].id,
      currentDocumentRevision: documents[0].revision,
      structureRevision: snapshot.project.structureRevision,
      snapshot
    });
    this.active.set(sessionId, handle);
    try {
      try {
        this.memory?.open({ invocationId: handle.invocationId, projectId: input.projectId, mode: "interactive", base: snapshot.memory });
      } catch {
        // Review can continue from the manuscript if optional Memory is unavailable.
      }
      const cancel = (): void => handle.cancel("Review cancelled");
      const unsubscribe = onActivity ? handle.subscribe(onActivity) : () => undefined;
      if (signal?.aborted) cancel();
      else signal?.addEventListener("abort", cancel, { once: true });
      try {
        const outcome = await handle.result;
        if (this.active.get(sessionId) !== handle || signal?.aborted) throw new Error("Review cancelled");
        const citations = literature?.citations(outcome.value);
        if (citations?.length) source.citations = citations;
        const report: ReviewReport = {
          id: sessionId, projectId: input.projectId,
          title: outcome.value.title, content: outcome.value.content,
          createdAt: new Date().toISOString(), source,
          provenance: {
            invocationId: handle.invocationId,
            taskVersion: task.version,
            promptVersion: task.version,
            schemaVersion: task.primaryTerminal.input.version,
            provider: outcome.diagnostics.provider,
            model: outcome.diagnostics.model
          }
        };
        this.unsaved.set(sessionId, report);
        try {
          return this.save(input.projectId, sessionId);
        } catch {
          // A storage error must not hide a successfully generated review.
          return reportResult(report, false);
        }
      } finally {
        unsubscribe();
        signal?.removeEventListener("abort", cancel);
      }
    } finally {
      this.memory?.close(handle.invocationId);
      if (this.active.get(sessionId) === handle) this.active.delete(sessionId);
    }
  }

  list(projectId: string): ReviewReport[] {
    return this.store.listReviewReports(projectId).map(({ id, projectId: owner, title, content, createdAt, source }) => ({
      id, projectId: owner, title, content, createdAt, source: structuredClone(source)
    }));
  }

  save(projectId: string, sessionId: string): ReviewResult {
    const pending = this.unsaved.get(sessionId);
    if (pending && pending.projectId !== projectId) throw new Error("Review belongs to another project");
    const report = pending ?? this.store.getReviewReport(projectId, sessionId);
    if (!report) throw new Error("Review is no longer available");
    const saved = this.store.saveReviewReport(report);
    this.unsaved.delete(sessionId);
    return reportResult(saved, true);
  }

  flushReports(): void {
    for (const report of [...this.unsaved.values()]) this.save(report.projectId, report.id);
  }

  remove(projectId: string, id: string): boolean {
    return this.store.deleteReviewReport(projectId, id);
  }

  discard(sessionId: string): void {
    this.active.get(sessionId)?.cancel("Review cancelled");
    this.active.delete(sessionId);
  }

  discardAll(): void {
    for (const handle of this.active.values()) handle.cancel("Review cancelled");
    this.active.clear();
  }
}

function reportResult(report: ReviewReport, saved: boolean): ReviewResult {
  return {
    sessionId: report.id, title: report.title, content: report.content,
    createdAt: report.createdAt, source: structuredClone(report.source), saved
  };
}
