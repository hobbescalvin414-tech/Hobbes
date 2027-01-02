import { randomUUID } from "node:crypto";
import { projectManuscript, projectManuscriptParagraphs } from "../domain/manuscript";
import { chatInstructions, deepInstructions, organizeInstructions } from "../runtime/chatInstructions";
import { readProviderResponse } from "../runtime/providerResponse";
import { createCostAccumulator, createUsageAccumulator } from "../runtime/usage";
import type { CanonicalMessage, CanonicalRequest, ProviderAdapter, ToolCallBlock } from "../runtime/types";
import { Directory, Workbench, type View, type Entry } from "../runtime/workbench";
import { messageId, type Turn, type ChatStore } from "../storage/chat";
import type { WritingHistory } from "../storage/writingHistory";
import type { DeveloperLog } from "../main/developerLog";
import { ChatTools } from "./chatTools";
import { hints } from "./chatSearch";
import { ChatSources } from "./chatSources";

function message(text: string, role: "system" | "user" = "user"): CanonicalMessage {
  return { role, id: randomUUID(), content: [{ type: "text", text }] };
}
const calls = (m: Extract<CanonicalMessage, { role: "assistant" }>) =>
  m.content.filter((b): b is ToolCallBlock => b.type === "tool_call");
const overflow = "本轮输入和必要材料超过模型窗口，请缩小附件或读取范围后重试。原问题已保留。";

function completeItems(items: unknown[]) {
  return items.flatMap((x) => {
    const item = x as { id: string; text?: string; summary?: string };
    return item && (item.text !== undefined || item.summary !== undefined) ? [item.id] : [];
  });
}
export class ChatRun {
  readonly limit: number;
  readonly deepLimit: number;
  readonly bench: Workbench;
  readonly tools: ChatTools;
  readonly profile;
  readonly recent: string[];
  readonly changes: string[];
  readonly invocation = randomUUID();
  readonly original: View;
  readonly author: Entry;
  private readonly tail: CanonicalMessage[] = [];
  private readonly omit = new Set<string>();
  private readonly attachments: unknown[] = [];
  private compact = false;
  private matches?: ReturnType<typeof hints>;
  private recovered = false;
  private readonly ids = new Set<string>();
  before = 0;
  constructor(
    readonly storage: ChatStore,
    readonly source: ChatSources,
    readonly history: WritingHistory,
    readonly provider: ProviderAdapter,
    readonly turn: Turn,
    readonly prior: Turn[],
    view: View,
    readonly version: number,
    readonly signal: AbortSignal,
    readonly emit: (phase: string, text: string) => void,
    readonly log?: DeveloperLog
  ) {
    const caps = provider.capabilities(provider.model);
    const capacity = Math.floor((caps.contextWindow - caps.maxOutputTokens) * 0.96);
    this.limit = Math.min(258000, capacity);
    this.deepLimit = Math.min(500000, capacity);
    this.original = structuredClone(view);
    this.profile = storage.profiles.chat(source.project);
    this.changes = source.changes(prior.at(-1)?.base);
    this.recent = prior.slice(-2).flatMap((t) => [messageId("user", t.id), messageId("assistant", t.id)]);
    this.bench = new Workbench(
      view,
      prior.flatMap((t) => t.entries),
      source.check
    );
    this.tools = this.makeTools(this.bench, false);
    const id = messageId("user", turn.id);
    this.author = { id, turn: turn.id, at: turn.at, text: turn.text, role: "user", refs: [], depends: [] };
    this.bench.entries.set(id, this.author);

    turn.entries.push(this.author);
    const sel = turn.selection;
    if (sel) {
      const d = source.data.documents.find((d) => d.id === sel.documentId)!;
      const projection = projectManuscript(d.content);
      const start = [...projection.text.slice(0, projection.proseMirrorToUtf16.get(sel.from))].length;
      const end = [...projection.text.slice(0, projection.proseMirrorToUtf16.get(sel.to))].length;
      const range = projectManuscriptParagraphs(d.content).filter((p) => p.endChar > start && p.startChar < end);
      if (range.length) {
        const ref = source.ref("正文", d.id, range[0].number, range.at(-1)!.number);
        if (sel.quote.length > this.tools.size || range.length !== 1 || range[0].text !== sel.quote) ref.partial = true;
        this.author.refs.push(ref);
        const record: Entry = {
          id: "S" + turn.id,
          turn: turn.id,
          role: "tool",
          tool: "selection",
          text: sel.quote,
          refs: [ref],
          depends: [],
          at: turn.at
        };
        this.bench.entries.set(record.id, record);
        if (!ref.partial) this.tools.pending.add(record.id);
        this.tools.used.add(record.id);
        this.tools.handled.add(record.id);
        turn.entries.push(record);
      }
      this.attachments.push({
        ...sel,
        id: "S" + turn.id,
        quote: sel.quote.length > this.tools.size ? this.tools.page("S" + turn.id, sel.quote) : sel.quote,
        sources: this.author.refs
      });
    }
    if (turn.reference) {
      const item = this.bench.describe(turn.reference, "full", true);
      if (!item) throw Error("引用已失效");
      this.omit.add(turn.reference);
      const body = JSON.stringify(item);
      this.attachments.push(body.length > this.tools.size ? this.tools.page(turn.reference, body) : item);
      this.tools.opened.add(turn.reference);
    }
  }
  private makeTools(bench: Workbench, organizing: boolean) {
    return new ChatTools(
      this.source,
      bench,
      this.turn,
      this.history,
      this.profile,
      this.signal,
      organizing,
      Math.max(120, Math.min(12000, Math.floor(this.limit / 20))),
      this.changes
    );
  }
  private request(tools: ChatTools, messages: CanonicalMessage[], invocationId: string): CanonicalRequest {
    const [primaryTerminal, ...rest] = tools.definitions;
    return {
      invocationId,
      requestId: randomUUID(),
      model: this.provider.model,
      messages,
      tools: rest,
      primaryTerminal,
      toolChoice: "auto",
      maxOutputTokens: this.provider.capabilities(this.provider.model).maxOutputTokens
    };
  }
  private async count(request: CanonicalRequest) {
    const count = await this.provider.countTokens(request);
    this.signal.throwIfAborted();
    return count.inputTokens;
  }
  private async send(request: CanonicalRequest, tools: ChatTools, limit: number) {
    const tokens = await this.count(request);
    if (tokens > limit) throw Error(overflow);
    this.guard();
    const usage = createUsageAccumulator();
    let stream = "";
    const response = await readProviderResponse(
      this.provider,
      { next: randomUUID },
      request,
      this.signal,
      usage,
      createCostAccumulator(),
      () => {},
      (delta) => {
        if (!tools.organizing && !this.signal.aborted) this.emit("正在回复", (stream += delta));
      }
    );
    this.guard();
    this.log?.activity(
      this.source.project,
      tools.organizing ? "chat.organize" : "chat.request",
      tools.organizing ? "整理对话" : "侧栏对话",
      {
        tokens,
        limit,
        model: request.model,
        usage: { ...usage.snapshot() },
        tools: calls(response).map((c) => c.toolName!)
      },
      "info",
      "activity",
      request.requestId
    );
    if (response.stop === "length") throw Error("回复超过模型输出限制");
    return response;
  }
  guard() {
    this.signal.throwIfAborted();
    const { project, base, db } = this.source;
    if (this.storage.view(project).version !== this.version) throw Error("工作台已失效");
    const books = this.source.library.list(project).books;
    if (
      Object.entries(base.books).some(([id, version]) => !books.some((b) => b.id === id && b.version === version)) ||
      Number(
        db.prepare("SELECT generation FROM project_memory_state WHERE project_id=?").get(project)?.generation ?? 0
      ) !== base.epoch ||
      this.storage.profiles.read(project).revision !== base.profile
    )
      throw Error("可读资料已变化，请重试。");
  }
  private render(bench = this.bench, compact = this.compact) {
    const visible = bench.visible(
      this.recent,
      new Set([...this.omit, ...this.tools.opened, ...this.tools.handled, this.author.id]),
      compact
    );
    this.matches ??= this.prior.length
      ? hints(
          bench,
          this.turn.text,
          new Set([...visible.shown, this.author.id, ...this.omit]),
          this.author.refs[0],
          this.source
        )
      : [];
    const matches = this.matches;
    const messages = [message(chatInstructions, "system")];
    if (this.profile.summary)
      messages.push(message(JSON.stringify({ "USER.md": this.profile.summary, authority: "参考" })));
    if (visible.out.length) messages.push(message(JSON.stringify({ 历史材料: visible.out })));
    messages.push(
      message(this.changes.slice(0, 12).join("\n") + (this.changes.length > 12 ? "\n更多位置见 read_changes" : ""))
    );
    if (matches.length) messages.push(message(JSON.stringify({ 历史线索: matches })));
    if (this.attachments.length) messages.push(message(JSON.stringify({ 明确附件: this.attachments })));
    messages.push(message("[" + this.author.id + "]\n" + this.turn.text), ...this.tail);
    return { request: this.request(this.tools, messages, this.invocation), shown: completeItems(visible.out) };
  }
  async answer() {
    for (let step = 0; step < 32; step++) {
      let current = this.render();
      let tokens = await this.count(current.request);
      if (tokens >= this.limit * 0.9 && this.prior.length && !this.recovered) {
        const minimum = await this.count(this.render(this.bench, true).request);
        if (minimum < tokens) {
          this.recovered = true;
          this.emit("正在整理上下文", "");
          await this.organize(true, tokens);
          current = this.render();
          tokens = await this.count(current.request);
        }
      }
      if (tokens > this.limit) {
        this.compact = true;
        current = this.render();
        tokens = await this.count(current.request);
      }
      this.before = tokens;
      const response = await this.send(current.request, this.tools, this.limit);
      for (const id of [...current.shown, this.author.id, ...this.omit, ...this.tools.pending]) {
        if (this.tools.pages.has(id) && this.tools.ranges.get(id)! < [...this.tools.pages.get(id)!].length) continue;
        this.bench.deliver(id);
        if (this.bench.fresh.has(id)) this.bench.current.add(id);
        const e = this.bench.entries.get(id);
        if (e?.role === "tool" && !this.bench.state(id).stale)
          for (const ref of e.refs) {
            if (ref.partial || e.stub) continue;
            const check = this.source.check(ref);
            const key = ref.kind === "正文" ? this.source.ref(ref.kind, ref.key, check.start, check.end) : ref;
            this.tools.locations.set(JSON.stringify(key), id);
            if (key.version === ref.version) this.bench.current.add(id);
          }
      }
      const batch = calls(response);
      if (!batch.length) {
        const text = response.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (!text.trim() || response.stop !== "stop") throw Error("未收到完整回复");
        if ([...text.matchAll(/\[资料(\d+)\]/gu)].some((m) => !this.turn.citations[Number(m[1]) - 1]))
          throw Error("回复缺少核验过的引文");
        const id = messageId("assistant", this.turn.id);
        const entry: Entry = {
          id,
          turn: this.turn.id,
          role: "assistant",
          at: new Date().toISOString(),
          text,
          refs: this.tools.preview,
          depends: [
            ...new Set([this.author.id, ...this.tools.used, ...this.tools.opened, ...this.bench.repeated(text)])
          ]
        };
        entry.versions = Object.fromEntries(
          entry.depends.filter((k) => this.bench.folder(k)).map((k) => [k, this.bench.seenVersions.get(k) ?? -1])
        );
        this.turn.entries.push(entry);
        this.bench.entries.set(id, entry);
        this.guard();
        const future = new Workbench(this.bench.view, [...this.bench.entries.values()], this.source.check);
        const next = future.visible([...this.recent.slice(-2), this.author.id, id]);
        const nextMessages = [message(chatInstructions, "system"), message(JSON.stringify({ 历史材料: next.out }))];
        this.before = Math.max(tokens, await this.count(this.request(this.tools, nextMessages, this.invocation)));
        this.guard();
        const latest = this.live();
        const verified = new Workbench(this.bench.view, [...this.bench.entries.values()], latest.check);
        if (
          verified.view.folders.some(
            (f) =>
              f.revision !== this.original.folders.find((o) => o.id === f.id)?.revision && verified.state(f.id).stale
          )
        )
          verified.view = this.original;
        this.turn.answer = text;
        this.turn.status = "done";
        this.storage.complete(this.source.project, this.turn, this.version, verified);
        return;
      }
      this.tail.push(response);
      for (const call of batch) {
        if (this.ids.has(call.callId!)) throw Error("重复工具编号");
        this.ids.add(call.callId!);
        this.emit(call.toolName ?? "正在查阅", "");
        this.tail.push(await this.tools.call(call, batch.length === 1));
        this.guard();
        this.emit("思考", "");
        this.storage.update(this.source.project, this.turn);
      }
    }
    throw Error("本轮查阅次数过多，请重试。");
  }
  private live() {
    return new ChatSources(
      this.source.db,
      this.storage.store.getProject(this.source.project),
      this.source.library,
      this.source.base.through,
      this.profile.revision,
      this.source.base.at
    );
  }
  async organize(deep: boolean, before = this.before) {
    const last = this.bench.view.maintenance;
    const through = this.prior.length;
    if (last && last.deep === deep && last.after > this.limit * 0.6 && before - last.after < this.limit * 0.08) return;
    const working = new Workbench(
      structuredClone(this.original),
      this.prior.flatMap((t) => t.entries),
      this.source.check
    );
    working.view.serial = this.bench.view.serial;
    const tools = this.makeTools(working, true),
      limit = deep ? this.deepLimit : this.limit;
    const invocation = randomUUID();
    const stats = this.history.list(
      this.source.project,
      this.prior.at(-2)?.base.through ?? 0,
      this.source.base.through,
      40
    ).items;
    const overlaps = new Map<string, Set<string>>();
    for (const documentId of new Set(stats.map((g) => g.documentId))) {
      const doc = this.source.data.documents.find((d) => d.id === documentId);
      if (!doc) continue;
      const anchors = this.history.paragraphAnchors(this.source.project, doc);
      if (!anchors.size) continue;
      for (const e of working.entries.values()) {
        if (working.archived(e.id)) continue;
        for (const ref of e.refs) {
          if (ref.kind !== "正文" || ref.key !== documentId || ref.partial) continue;
          const { start, end } = this.source.check(ref);
          if (!start || !end) continue;
          for (const [group, paragraphs] of anchors) {
            if (!paragraphs.some((p) => start <= p && p <= end)) continue;
            const ids = overlaps.get(group) ?? new Set<string>();
            ids.add(e.id);
            overlaps.set(group, ids);
          }
        }
      }
    }
    const { out: entries, shown } = working.visible(this.recent);
    for (const t of this.prior.slice(-2))
      for (const e of t.entries)
        if (e.role === "tool" && !shown.has(e.id) && !working.archived(e.id)) {
          const item = working.describe(e.id, "title");
          if (item) entries.push(item);
        }
    let after = before;
    try {
      const queue = [entries];
      let split = false,
        merging = false;
      const originalFolders = new Set(working.view.folders.map((f) => f.id));
      let passes = 0;
      while (queue.length) {
        if (++passes > 24) throw Error(overflow);
        const items = queue.shift()!;
        const prompt = [
          message(organizeInstructions + (deep ? "\n" + deepInstructions : ""), "system"),
          message(
            JSON.stringify({
              目标: Math.floor(this.limit * 0.57),
              用量: before,
              变化: this.changes.slice(0, 12),
              修改组: stats.map((g) => ({
                id: g.id,
                文档: g.documentId,
                版本数: g.variants,
                重叠段落材料: [...(overlaps.get(g.id) ?? [])].slice(-4)
              })),
              工作台: items,
              使用: items.map((item) => {
                const id = (item as { id: string }).id;
                return [id, working.view.access[id], JSON.stringify(item).length];
              })
            })
          )
        ];
        if ((await this.count(this.request(tools, prompt, invocation))) > limit) {
          if (items.length < 2) throw Error(overflow);
          if (merging) throw Error(overflow);
          split = true;
          const mid = Math.ceil(items.length / 2);
          queue.unshift(items.slice(0, mid), items.slice(mid));
          continue;
        }
        working.delivered.clear();
        working.seenVersions.clear();
        working.current.clear();
        tools.pending.clear();
        tools.locations.clear();
        tools.opened.clear();
        for (let i = 0; i < 6; i++) {
          const response = await this.send(this.request(tools, prompt, invocation), tools, limit);
          for (const id of completeItems(items)) working.deliver(id);
          for (const id of tools.pending) {
            working.deliver(id);
            if (working.fresh.has(id)) working.current.add(id);
          }
          const batch = calls(response);
          if (!batch.length) throw Error("没有整理结果");
          prompt.push(response);
          let done = false;
          for (const c of batch) {
            const result = await tools.call(c, batch.length === 1);
            prompt.push(result);
            if (result.status !== "ok") throw Error("整理操作不可用");
            if (c.toolName === "manage_context") {
              const value = JSON.parse((result.content[0] as { text: string }).text).value;
              if (!value?.expanded?.length) done = true;
            }
          }
          if (done) break;
          if (i === 5) throw Error("整理未结束");
        }
        if (!queue.length && deep && split && !merging) {
          const summaries = working.view.folders
            .filter((f) => !originalFolders.has(f.id))
            .map((f) => working.describe(f.id, "summary"));
          if (summaries.length > 1) {
            merging = true;
            queue.push(summaries);
          }
        }
      }
      this.guard();
      const live = this.live();
      const checked = new Workbench(working.view, [...working.entries.values()], live.check);
      const stubs: Entry[] = [];
      for (const f of working.view.folders) {
        if (f.revision === this.bench.folder(f.id)?.revision) continue;
        if (checked.state(f.id).stale) throw Error("整理依据已改");
        for (const id of f.basis)
          if (!this.bench.entries.has(id) && working.entries.has(id)) {
            const e = working.entries.get(id)!;
            const stub = { ...e, stub: true, text: "" };
            if (!stubs.some((s) => s.id === id)) stubs.push(stub);
          }
      }
      const cost = async (b: Workbench) =>
        this.count(
          this.request(
            this.tools,
            [message(chatInstructions, "system"), message(JSON.stringify({ 历史材料: b.visible(this.recent).out }))],
            invocation
          )
        );
      const saved = (await cost(this.bench)) - (await cost(working));
      this.guard();
      if (saved > 0) {
        const refreshed = this.live();
        const final = new Workbench(working.view, [...working.entries.values()], refreshed.check);
        if (
          working.view.folders.some((f) => f.revision !== this.bench.folder(f.id)?.revision && final.state(f.id).stale)
        )
          throw Error("复核过期");
        for (const stub of stubs) {
          this.bench.entries.set(stub.id, stub);
          this.turn.entries.push(stub);
        }
        // Local operations made while answering take precedence over overlapping maintenance.
        for (const f of this.bench.view.folders) {
          if (JSON.stringify(f) === JSON.stringify(this.original.folders.find((o) => o.id === f.id))) continue;
          working.view.folders = working.view.folders.filter((x) => x.id !== f.id);
          working.view.folders.push(f);
        }
        for (const id of new Set([...Object.keys(this.original.levels), ...Object.keys(this.bench.view.levels)])) {
          if (this.original.levels[id] === this.bench.view.levels[id]) continue;
          if (this.bench.view.levels[id]) working.view.levels[id] = this.bench.view.levels[id];
          else delete working.view.levels[id];
        }
        new Directory(working.view.folders).validate();
        this.bench.view = working.view;
        after = before - saved;
      }
    } catch {
      this.signal.throwIfAborted();
    } finally {
      this.provider.invalidateTokenCount?.(invocation);
    }
    this.guard();
    this.bench.view.maintenance = { through, before, after, deep };
  }
}
