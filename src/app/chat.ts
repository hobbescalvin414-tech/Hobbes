import { randomUUID } from "node:crypto";
import { manuscriptSelectionMatches } from "../domain/manuscript";
import type { DeveloperLog } from "../main/developerLog";
import type { ProviderAdapter } from "../runtime/types";
import type { ChatCommand, ChatPage, ChatProgress, PublicTurn } from "../shared/chat";
import { ChatStore, type Turn, transaction } from "../storage/chat";
import type { SqliteStore } from "../storage/SqliteStore";
import type { WritingHistory } from "../storage/writingHistory";
import type { AuthorProfiles } from "./authorProfiles";
import { ChatRun } from "./chatRun";
import { ChatSources, localTime } from "./chatSources";
import type { CruiseController } from "./cruise";
import type { Library } from "./library";

type Job = { release?: () => void; controller: AbortController; turn?: Turn; phase: string; stream: string };
function visible(t: Turn): PublicTurn {
  const { id, text, selection, reference, at, status, activity, error, attempt } = t;
  return {
    id,
    text,
    selection,
    reference,
    at,
    status,
    activity,
    error,
    attempt,
    ...(status === "done" ? { cards: t.cards, citations: t.citations, answer: t.answer } : { cards: [], citations: [] })
  };
}
export class Chat {
  readonly storage: ChatStore;
  private jobs = new Map<string, Job>();
  constructor(
    readonly store: SqliteStore,
    readonly history: WritingHistory,
    readonly profiles: AuthorProfiles,
    readonly library: Library,
    readonly provider: () => ProviderAdapter,
    readonly cruise: Pick<CruiseController, "beginInteractive" | "endInteractive">,
    readonly log?: DeveloperLog
  ) {
    this.storage = new ChatStore(store, profiles);
  }
  private admitting?: Promise<void>;
  private async admit(project: string, job: Job) {
    const signal = job.controller.signal;
    while (this.admitting) await this.admitting;
    signal.throwIfAborted();
    let finish!: () => void;
    this.admitting = new Promise((resolve) => {
      finish = resolve;
    });
    try {
      await this.cruise.beginInteractive(project);
      job.release = () => {
        job.release = undefined;
        this.cruise.endInteractive(project);
      };
      if (signal.aborted) job.release();
    } finally {
      this.admitting = undefined;
      finish();
    }
  }
  stop(project?: string) {
    for (const [id, job] of this.jobs) {
      if (project && project !== id) continue;
      this.jobs.delete(id);
      job.controller.abort();
      job.release?.();
      if (job.turn?.status === "pending") {
        job.turn.status = "stopped";
        this.storage.update(id, job.turn);
      }
    }
  }
  private page(project: string): ChatPage {
    const job = this.jobs.get(project);
    const books = this.library.list(project).books;
    const records = this.storage.turns(project);
    const turns = records.map(visible);
    for (const [i, t] of turns.entries()) {
      t.unavailable = ["U" + t.id, "A" + t.id].filter(
        (key) => t.status !== "done" || !records[i].entries.some((e) => e.id === key)
      );
      t.citations = t.citations
        .map((p, i) => ({ ...p, number: i + 1 }))
        .filter((p) => books.some((b) => b.id === p.book.id && b.version === p.book.version));
    }
    return { turns, busy: !!job?.turn, stream: job?.stream, phase: job?.phase };
  }
  revoke(id: string) {
    this.stop(id);
    this.storage.revoke(
      id,
      new ChatSources(
        this.store.db,
        this.store.getProject(id),
        this.library,
        0,
        this.profiles.read(id).revision,
        localTime()
      )
    );
  }
  private snapshot(id: string) {
    if (this.store.recoveryDocumentIds(id).length) throw Error("请先恢复正文");
    return new ChatSources(
      this.store.db,
      this.store.getProject(id),
      this.library,
      this.history.seal(id),
      this.profiles.read(id).revision,
      localTime()
    );
  }
  async command(project: string, input: ChatCommand, notify: (e: ChatProgress) => void = () => {}): Promise<ChatPage> {
    if (input.action === "list") return this.page(project);
    if (input.action === "adopt" || input.action === "ignore") {
      const annotation = this.storage.decide(project, input.id, input.action === "adopt");
      return { ...this.page(project), annotation };
    }
    if (input.action === "stop" || input.action === "delete" || input.action === "clear") {
      this.stop(project);
      if (input.action !== "stop") this.storage.remove(project, input.action === "delete" ? input.id : undefined);
      return this.page(project);
    }
    if (this.jobs.get(project)?.turn) throw Error("正在回复");
    this.stop(project);
    this.revoke(project);
    const previous = this.storage.turns(project);
    const old = input.action === "retry" ? previous.find((t) => t.id === input.id) : undefined;
    if (input.action === "retry" && (!old || old.status === "done" || old.status === "pending"))
      throw Error("这轮无法重试");
    const job: Job = { controller: new AbortController(), phase: "正在阅读", stream: "" };
    this.jobs.set(project, job);
    const { signal } = job.controller;
    let run: ChatRun | undefined;
    try {
      const source = this.snapshot(project);
      const sel = input.action === "send" ? input.selection : old?.selection;
      const doc = sel && source.data.documents.find((d) => d.id === sel.documentId);
      if (sel && (!doc || !manuscriptSelectionMatches(doc.content, sel))) throw Error("选段已改，请重新核对。");
      const t: Turn = {
        id: old?.id ?? randomUUID(),
        at: old?.at ?? source.base.at,
        text: input.action === "send" ? input.text : old!.text,
        reference: input.action === "send" ? input.reference : old?.reference,
        selection: sel && doc ? { ...sel, revision: doc.revision } : undefined,
        base: { ...source.base, at: old?.at ?? source.base.at },
        status: "pending",
        attempt: (old?.attempt ?? 0) + 1,
        activity: [],
        calls: old?.calls ?? [],
        effects: [],
        entries: [],
        cards: [],
        citations: []
      };
      this.storage.start(project, t, source);
      job.turn = t;
      const emit = (phase: string, stream: string) => {
        if (signal.aborted) return;
        Object.assign(job, { phase, stream });
        notify({ projectId: project, id: t.id, phase, stream, activity: t.activity });
      };
      emit(job.phase, "");
      await this.admit(project, job);
      signal.throwIfAborted();
      const { version, state } = this.storage.view(project);
      run = new ChatRun(
        this.storage,
        source,
        this.history,
        this.provider(),
        t,
        previous.filter((v) => v.status === "done").sort((a, b) => a.completed! - b.completed!),
        state,
        version,
        signal,
        emit,
        this.log
      );
      await run.answer();
      signal.throwIfAborted();
      if (
        run.before >= run.limit * 0.75 &&
        !(run.bench.view.maintenance?.deep && run.bench.view.maintenance.through === run.prior.length)
      ) {
        job.turn = undefined;
        job.stream = "";
        job.phase = "";
        void this.maintain(project, job, run)
          .catch(() => {})
          .finally(() => {
            if (this.jobs.get(project) === job) this.jobs.delete(project);
          });
      }
    } catch (error) {
      if (!job.turn) throw error;
      if (!signal.aborted) {
        job.turn.status = "failed";
        delete job.turn.answer;
        job.turn.error = error instanceof Error ? error.message : "回复失败";
        this.storage.update(project, job.turn);
      }
    } finally {
      if (run) run.provider.invalidateTokenCount?.(run.invocation);
      job.release?.();
      if ((job.turn || !run) && this.jobs.get(project) === job) this.jobs.delete(project);
    }
    return this.page(project);
  }
  private async maintain(project: string, job: Job, previous: ChatRun) {
    const { state, version } = this.storage.view(project);
    const prior = this.storage
      .turns(project)
      .filter((t) => t.status === "done")
      .sort((a, b) => a.completed! - b.completed!);
    const t = prior.at(-1)!;
    const temp = { ...t, id: randomUUID(), selection: undefined, reference: undefined, entries: [], text: "" };
    const run = new ChatRun(
      this.storage,
      this.snapshot(project),
      this.history,
      previous.provider,
      temp,
      prior,
      state,
      version,
      job.controller.signal,
      () => {},
      this.log
    );
    await run.organize(false, previous.before);
    run.guard();
    transaction(this.store, () => {
      this.storage.commit(project, version, run.bench.view);
      if (temp.entries.length) {
        const latest = this.storage.turns(project).find((x) => x.id === t.id)!;
        latest.entries.push(...run.turn.entries.filter((e) => e.role === "tool").map((e) => ({ ...e, turn: t.id })));
        this.storage.update(project, latest);
      }
    });
  }
}
