import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineSchema } from "../runtime/schema";
import type { ProviderToolDefinition, ToolCallBlock, ToolResultMessage } from "../runtime/types";
import { durableOperations, type Source, type Workbench } from "../runtime/workbench";
import { libraryRead, librarySearch, type Passage } from "../shared/library";
import { type Turn } from "../storage/chat";
import type { WritingHistory } from "../storage/writingHistory";
import type { AuthorProfiles } from "./authorProfiles";
import type { ChatSources } from "./chatSources";
import { querySchema, searchContext } from "./chatSearch";

const offset = z.int().nonnegative().optional(),
  id = z.string().min(1).max(160);
const page = z.strictObject({ offset });
const sources = z.array(id).min(1).max(10);
const passageKey = (p: Passage) => [p.book.id, p.book.version, p.paragraph].join("/");
type Output = { value: unknown; refs?: Source[]; evidence?: boolean; temporary?: boolean };
export class ChatTools {
  readonly definitions: ProviderToolDefinition[] = [];
  readonly handlers = new Map<string, (input: unknown) => Promise<Output>>();
  readonly used = new Set<string>();
  readonly preview: Source[] = [];
  readonly passages = new Map<string, Passage>();
  readonly locations = new Map<string, string>();
  readonly pending = new Set<string>();
  readonly deferred = new Map<string, string[]>();
  readonly handled = new Set<string>();
  readonly opened = new Set<string>();
  readonly pages = new Map<string, string>();
  readonly ranges = new Map<string, number>();
  private readonly pageEvidence = new Set<string>();
  private readonly verifiedPassages = new Set<string>();
  constructor(
    readonly source: ChatSources,
    readonly bench: Workbench,
    readonly turn: Turn,
    history: WritingHistory,
    profile: ReturnType<AuthorProfiles["chat"]>,
    readonly signal: AbortSignal,
    readonly organizing: boolean,
    readonly size: number,
    changes: string[]
  ) {
    const { project, base, library, data } = source;
    const add = <T>(
      name: string,
      description: string,
      schema: z.ZodType<T>,
      run: (v: T) => Output | Promise<Output>
    ) => {
      this.definitions.push({ name, description, inputSchema: defineSchema("1", schema).jsonSchema() });
      this.handlers.set(name, async (input) => run(schema.parse(input)));
    };
    add(
      "manage_context",
      "单独批量操作。expand 按编号回读原话、相邻轮次或一层目录。fold 建目录，summarize 复核并替换，ids 仅填已读依据，quotes 选作者原话编号。note 未决事项，reference 加引用，visibility 调整可见程度。",
      durableOperations,
      ({ operations }) => {
        const previous = bench.view;
        const pending = new Set(this.pending),
          opened = new Set(this.opened);
        bench.view = structuredClone(previous);
        try {
          const expanded = operations.flatMap((op) =>
            op.op === "expand" ? this.expand(op.id, op.neighbors ?? 0, op.offset ?? 0) : []
          );
          const created = bench.apply(operations, organizing);
          return { value: { expanded, created }, temporary: true };
        } catch (error) {
          bench.view = previous;
          for (const k of this.pending) if (!pending.has(k)) this.pending.delete(k);
          for (const k of this.opened) if (!opened.has(k)) this.opened.delete(k);
          throw error;
        }
      }
    );
    add(
      "search_context",
      "查本项目历史原话、回复、资料和目录含归档。时间用 ISO 日期。命中后 manage_context expand 回读。",
      querySchema,
      async (q) => {
        const hits = await searchContext(source, bench, q, signal);
        for (const hit of hits) if (!hit.status) this.used.add(hit.id);
        return { value: hits, temporary: true };
      }
    );
    add("read_changes", "按 offset 查看本次变化详情", page, ({ offset = 0 }) => ({
      value: [...changes, ...source.details].slice(offset, offset + 20),
      temporary: true
    }));
    add(
      "read_page",
      "按结果编号、字符 offset 续读过长的返回值或附件",
      z.strictObject({ id, offset: z.int().nonnegative() }),
      ({ id, offset }) => {
        const body = this.pages.get(id);
        if (!body) throw Error("没有可读分页");
        const value = this.page(id, body, offset);
        if (this.ranges.get(id) === value.total) {
          for (const key of this.deferred.get(id) ?? []) this.pending.add(key);
          this.deferred.delete(id);
        }
        if (this.ranges.get(id) === value.total && this.pageEvidence.has(id)) {
          const entry = bench.entries.get(id);
          if (entry) {
            for (const s of entry.refs) {
              delete s.partial;
              if (s.kind === "资料") this.verifiedPassages.add([s.key, s.version, s.start].join("/"));
            }
            bench.fresh.add(id);
          }
        }
        return { value, temporary: true };
      }
    );
    add("list_chapters", "列出文档编号、修订号与段数", page, ({ offset = 0 }) => ({
      value: base.docs.slice(offset, offset + 30).map((d) => ({ ...d, count: source.text.get(d.id)?.length })),
      temporary: true
    }));
    add(
      "read_manuscript_range",
      "按文档编号读当前稿。段号从1起，两端包含，划线为旧稿。",
      z.strictObject({ documentId: id, startParagraph: z.int().positive(), endParagraph: z.int().positive() }),
      ({ documentId: key, startParagraph: start, endParagraph: end }) => {
        const lines = source.text.get(key);
        if (!lines || end < start || start > lines.length) throw Error("请核对文档和段号");
        const items = [],
          refs: Source[] = [];
        let n = start,
          length = 0;
        for (; n <= Math.min(lines.length, end, start + 39); n++) {
          const ref = source.ref("正文", key, n),
            text = lines[n - 1];
          if (items.length && length + text.length > size / 2) break;
          const at = this.locations.get(JSON.stringify(ref));
          if (at) {
            this.used.add(at);
            items.push({ paragraph: n, see: at });
          } else {
            items.push({ paragraph: n, text });
            refs.push(ref);
          }
          length += text.length + 180;
        }
        return { value: { items, next: n <= Math.min(end, lines.length) ? n : undefined }, refs, evidence: true };
      }
    );
    add("list_memory_files", "列本书 Memory 目录", page, ({ offset = 0 }) => ({
      value: data.memory.files.slice(offset, offset + 30).map((f) => ({ path: f.path, revision: f.revision })),
      temporary: true
    }));
    add("read_memory_file", "按路径读取 Memory 文件，仅供参考", z.strictObject({ path: id }), ({ path }) => {
      const f = data.memory.files.find((f) => f.path === path);
      if (!f) throw Error("文件不存在");
      const ref = source.ref("记忆", path),
        see = this.locations.get(JSON.stringify(ref));
      if (see) this.used.add(see);
      return see ? { value: { see }, temporary: true } : { value: f.content, refs: [ref], evidence: true };
    });
    add("search_library", "查本书获准文学资料，空 query 列书目。命中不能作引文。", librarySearch, async (input) => {
      const result = await library.search(project, input, signal, true, source.books);
      for (const hit of result.hits) this.preview.push(source.ref("资料", hit.book.id, hit.paragraph));
      return { value: result, temporary: true };
    });
    add("read_library", "按书目 id、version、paragraph 回读原文", libraryRead, (input) => {
      if (base.books[input.id] !== input.version) throw Error("版本已变化");
      const items = library.read(project, input);
      const fresh = items.filter((p) => {
        const at = this.locations.get(JSON.stringify(source.ref("资料", input.id, p.paragraph)));
        if (!at) return true;
        this.used.add(at);
        this.passages.set(passageKey(p), p);
        this.verifiedPassages.add(passageKey(p));
        return false;
      });
      for (const p of fresh) this.passages.set(passageKey(p), p);
      return {
        value: items.map((p) =>
          fresh.includes(p) ? p : { see: this.locations.get(JSON.stringify(source.ref("资料", input.id, p.paragraph))) }
        ),
        refs: fresh.map((p) => source.ref("资料", p.book.id, p.paragraph)),
        evidence: true
      };
    });
    if (organizing) return;
    add(
      "cite_library",
      "逐字核验本次已读引文并附可定位出处，正文用 [资料1] 等标记。",
      z.strictObject({ id, version: id, paragraph: z.int().positive(), quote: z.string().min(1).max(400) }),
      (q) => {
        const p = this.passages.get([q.id, q.version, q.paragraph].join("/"));
        if (
          !p ||
          !bench.delivered.has(this.locations.get(JSON.stringify(source.ref("资料", q.id, q.paragraph))) ?? "") ||
          !this.verifiedPassages.has(passageKey(p)) ||
          !library.verify(project, p).text.includes(q.quote)
        )
          throw Error("请先回读并核对引文");
        let index = turn.citations.findIndex((c) => passageKey(c) === passageKey(p) && c.text === q.quote);
        if (index < 0) index = turn.citations.push({ ...p, text: q.quote }) - 1;
        return { value: "[资料" + (index + 1) + "]", temporary: true };
      }
    );
    add("read_story_info", "读作者故事信息", z.strictObject({}), () => ({
      value: data.storyInfo,
      refs: [source.ref("故事")],
      evidence: true
    }));
    add("read_annotations", "按页读作者批注", page, ({ offset = 0 }) => ({
      value: data.annotations.slice(offset, offset + 10),
      refs: [source.ref("批注")],
      evidence: true
    }));
    add(
      "search_manuscript",
      "按原话定位当前稿，核实时再读原段",
      querySchema.pick({ query: true, offset: true }),
      ({ query, offset = 0 }) => {
        const hits = base.docs.flatMap((d) =>
          source.text
            .get(d.id)!
            .flatMap((s, i) => (s.includes(query) ? [{ id: d.id, revision: d.revision, paragraph: i + 1 }] : []))
        );
        return { value: hits.slice(offset, offset + 20), temporary: true };
      }
    );
    add(
      "read_writing_history",
      "省略 id 列创作组，按 H 编号展开，旧稿不作现状。",
      z.strictObject({ id: id.optional(), offset }),
      ({ id, offset }) => {
        if (!id) return { value: history.list(project, offset ?? 0, base.through), temporary: true };
        const seq = Number(id.slice(1).split(".")[0]);
        const g = history.list(project, seq - 1, seq, 1).items[0];
        if (!g || seq > base.through) throw Error("无对应创作组");
        return {
          value: history.expand(project, base.through, id, offset),
          refs: [source.ref("创作记录", g.documentId)]
        };
      }
    );
    add(
      "find_author_observations",
      "按关键词查作者画像和反例",
      querySchema.pick({ query: true, offset: true }),
      ({ query, offset = 0 }) => ({
        value: profile.items.filter((o) => JSON.stringify(o).includes(query)).slice(offset, offset + 5),
        refs: [source.ref("画像")]
      })
    );
    add(
      "propose_annotation",
      "仅为作者本轮明确附带的选段拟批注，需要作者另行确认。",
      z.strictObject({ text: z.string().trim().min(1).max(1500) }),
      ({ text }) => {
        if (!turn.selection) throw Error("本轮没有明确选段");
        if (!turn.cards.some((c) => c.text === text))
          turn.cards.push({ id: randomUUID(), anchor: turn.selection, text });
        return { value: "已拟候选，尚未采用", temporary: true };
      }
    );
    add(
      "remember",
      "成功回复后按来源写独立 Memory 或交画像候选。不得将设想和讨论当作正文事实。",
      z.strictObject({
        kind: z.enum(["作者设想", "正文事实", "讨论假设", "画像候选"]),
        text: z.string().trim().min(1).max(120),
        sources
      }),
      (effect) => {
        if (
          effect.sources.some(
            (x) => !bench.delivered.has(x) || bench.state(x).stale || bench.entries.get(x)?.refs.some((s) => s.partial)
          )
        )
          throw Error("需附已读来源");
        const entries = effect.sources.map((x) => bench.entries.get(x));
        if (
          effect.kind === "正文事实" &&
          !entries.some((e) => e?.refs.some((s) => s.kind === "正文" && !s.partial) && bench.current.has(e.id))
        )
          throw Error("请先读现稿");
        if ((effect.kind === "作者设想" || effect.kind === "画像候选") && !entries.some((e) => e?.role === "user"))
          throw Error("请附作者原话");
        effect.sources = [...new Set([...effect.sources, ...bench.repeated(effect.text)])];
        if (!turn.effects.some((e) => e.text === effect.text && e.kind === effect.kind)) turn.effects.push(effect);
        return { value: "已暂存", temporary: true };
      }
    );
  }
  page(id: string, text: string, offset = 0) {
    this.pages.set(id, text);
    const value = [...text];
    if ((this.ranges.get(id) ?? 0) === offset) this.ranges.set(id, Math.min(value.length, offset + this.size));
    return {
      id,
      offset,
      total: value.length,
      part: value.slice(offset, offset + this.size).join(""),
      next: offset + this.size < value.length ? offset + this.size : undefined
    };
  }
  expand(id: string, n: number, offset: number) {
    const b = this.bench,
      f = b.folder(id),
      e = b.entries.get(id);
    if ((!e && !f) || (e && b.state(id).blocked)) throw Error("编号不可用");
    const turns = [...new Set([...b.entries.values()].map((e) => e.turn))];
    const index = turns.indexOf(e?.turn ?? "");
    const keys = f
      ? f.children
      : n
        ? [...b.entries.values()]
            .filter((x) => x.role !== "tool" && Math.abs(turns.indexOf(x.turn) - index) <= n)
            .map((x) => x.id)
        : [id];
    b.view.access[id] = this.turn.id;
    if (f) {
      this.used.add(id);
    }
    return keys
      .slice(offset, offset + 20)
      .map((k) => {
        if (!f && (b.delivered.has(k) || this.opened.has(k)) && !b.state(k).stale) return { id: k, see: "已展开" };
        const result = b.describe(k, f ? "summary" : "full", true);
        if (f && result && b.folder(k) && !b.state(k).stale) this.pending.add(k);
        if (!f && result && !b.entries.get(k)?.stub) {
          this.pending.add(k);
          this.opened.add(k);
          if (!this.organizing && !b.state(k).stale && JSON.stringify(result).length <= this.size)
            b.view.levels[k] = "full";
        }
        return result;
      })
      .filter(Boolean);
  }
  async call(call: ToolCallBlock, solo: boolean): Promise<ToolResultMessage> {
    const name = call.toolName!,
      id = "M" + randomUUID(),
      callId = call.callId!;
    const previous = new Set(this.pending);
    const result: ToolResultMessage = { id, role: "tool", callId, toolName: name, status: "ok", content: [] };
    try {
      const handler = this.handlers.get(name);
      if (!handler || (name === "manage_context" && !solo)) throw Error("工具未授权或需要单独调用");
      const out = await handler(call.parsedInput);
      this.signal.throwIfAborted();
      const text = JSON.stringify(out.value);
      const long = text.length > this.size * 1.4 && name !== "read_page";
      const refs = out.refs ?? [];
      if (long && name === "manage_context") {
        const waiting = [...this.pending].filter((key) => !previous.has(key));
        this.deferred.set(id, waiting);
        for (const key of waiting) this.pending.delete(key);
      }
      if (!out.temporary) {
        const entry = {
          id,
          turn: this.turn.id,
          role: "tool" as const,
          tool: name,
          text,
          at: new Date().toISOString(),
          refs: refs.map((s) => (long ? { ...s, partial: true } : s)),
          depends: []
        };
        this.bench.entries.set(id, entry);
        if (!this.organizing) this.turn.entries.push(entry);
        if (long) this.deferred.set(id, [id]);
        else this.pending.add(id);
        this.used.add(id);
        this.handled.add(id);
        if (out.evidence && long) this.pageEvidence.add(id);
        if (out.evidence && !long) {
          for (const s of refs) if (s.kind === "资料") this.verifiedPassages.add([s.key, s.version, s.start].join("/"));
          this.bench.fresh.add(id);
          for (const ref of refs) this.locations.set(JSON.stringify(ref), id);
        }
      }
      result.content = [
        { type: "text", text: JSON.stringify({ id, refs, value: long ? this.page(id, text) : out.value }) }
      ];
    } catch (error) {
      this.signal.throwIfAborted();
      result.status = "error";
      result.content = [
        {
          type: "text",
          text:
            error instanceof z.ZodError ? "参数无效，请按定义重试" : error instanceof Error ? error.message : "工具失败"
        }
      ];
    }
    if (!this.organizing) {
      this.turn.calls.push({
        attempt: this.turn.attempt,
        id: callId,
        name,
        input: call.parsedInput,
        result: result.content
      });
      this.turn.activity.push(name + (result.status === "ok" ? "" : " 未完成"));
    }
    return result;
  }
}
