import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Chat } from "../src/app/chat";
import { ChatSources, diffText, localTime } from "../src/app/chatSources";
import { AuthorProfiles } from "../src/app/authorProfiles";
import { Library, prepareBook } from "../src/app/library";
import { SqliteStore } from "../src/storage/SqliteStore";
import { WritingHistory } from "../src/storage/writingHistory";
import { migrations } from "../src/storage/migrations";
import { FakeProvider, toolCallEvents } from "../src/runtime/fakeProvider";
import type { CanonicalRequest, ProviderAdapter, ProviderCallContext, ProviderEvent } from "../src/runtime/types";
import { Workbench, emptyView, type Entry } from "../src/runtime/workbench";
import { DeepSeekChatAdapter } from "../src/runtime/deepSeekProvider";

const text = (s: string): ProviderEvent[] => [
  { type: "response-start" },
  { type: "block-start", index: 0, block: "text" },
  { type: "text-delta", index: 0, text: s },
  { type: "block-end", index: 0 },
  { type: "response-end", finishReason: "stop" }
];
const body = (r: CanonicalRequest) => JSON.stringify(r.messages);
const author = (r: CanonicalRequest) =>
  body(r)
    .match(/U[0-9a-f-]{36}/gu)!
    .at(-1)!;
const material = (r: CanonicalRequest) => r.messages.filter((m) => m.role === "tool").at(-1)!.id;
const content = (...lines: string[]) => ({
  schemaVersion: 1 as const,
  value: { type: "doc", content: lines.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })) }
});
type Reply = (r: CanonicalRequest, ctx: ProviderCallContext) => ProviderEvent[] | Promise<ProviderEvent[]>;
class Script extends FakeProvider {
  replies: Reply[] = [];
  constructor() {
    super([]);
  }
  override async *stream(r: CanonicalRequest, ctx: ProviderCallContext) {
    this.requests.push(structuredClone(r));
    const next = this.replies.shift();
    if (!next) throw Error("unexpected call");
    yield* await next(r, ctx);
  }
  say(...answers: (Reply | string)[]) {
    this.replies.push(...answers.map((a) => (typeof a === "string" ? () => text(a) : a)));
  }
}
const clean: (() => void)[] = [];
afterEach(() => {
  for (const work of clean.splice(0).reverse()) work();
});
function fixture(path = ":memory:", provider?: ProviderAdapter) {
  const store = new SqliteStore(path);
  clean.push(() => store.close());
  const history = new WritingHistory(store.db),
    profiles = new AuthorProfiles(store, history),
    library = new Library(store.db);
  const model = new Script(),
    chat = new Chat(store, history, profiles, library, () => provider ?? model, {
      beginInteractive: async () => {},
      endInteractive: () => {}
    });
  const id =
    store.listProjects()[0]?.id ??
    store.createProject({
      template: "single",
      projectTitle: "测试",
      documents: [{ title: "", content: content("她读过信", "无关段落") }]
    }).project.id;
  const doc = store.getProject(id).documents[0];
  const send = (text: string) => chat.command(id, { action: "send", text });
  return { store, id, doc, chat, model, history, profiles, library, send };
}
function disk() {
  const dir = mkdtempSync(join(tmpdir(), "hobbes-chat-"));
  clean.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "isolated.sqlite");
}

it("migrates V25 with backup, handles restart, finds twice folded archived words and never injects unrelated history", async () => {
  const path = disk(),
    db = new DatabaseSync(path);
  for (const m of migrations.filter((m) => m.version <= 25)) db.exec(m.sql);
  db.exec("PRAGMA user_version=25");
  db.close();
  const f = fixture(path);
  const backup = new DatabaseSync(path + ".pre-v26.sqlite", { readOnly: true });
  expect(backup.prepare("PRAGMA user_version").get()?.user_version).toBe(25);
  backup.close();
  f.model.say(
    (r) =>
      toolCallEvents("a", "manage_context", {
        operations: [
          { op: "fold", ids: [author(r)], title: "出行", summary: "选项" },
          { op: "fold", ids: ["F1"], title: "待议", summary: "选择" },
          { op: "visibility", id: "F2", level: "archive" }
        ]
      }),
    "知道了",
    "春天",
    "夏天"
  );
  await f.send("璇拒绝蓝色末班车");
  await f.send("春季？");
  await f.send("夏季？");
  expect(f.chat.storage.view(f.id).state.folders).toHaveLength(2);
  const first = body(f.model.requests[0]);
  expect(first).not.toContain("上一轮");
  expect(first).not.toContain("她读过信");
  f.store.close();
  clean.pop();
  const next = fixture(path);
  const other = next.store.createProject({ template: "single", projectTitle: "其他" }).project.id;
  next.model.say(
    "另一本",
    () => toolCallEvents("s", "search_context", { query: "璇 末班车", role: "user" }),
    (r) => {
      const output = JSON.parse((r.messages.at(-1)!.content[0] as { text: string }).text);
      return toolCallEvents("e", "manage_context", {
        operations: [{ op: "expand", id: output.value[0].id, neighbors: 1 }]
      });
    },
    "当时她拒绝上车"
  );
  await next.chat.command(other, { action: "send", text: "璇末班车跨项目秘密" });
  const result = await next.send("我还是觉得她不会这么做");
  expect(result.turns.at(-1)?.status).toBe("done");
  expect(body(next.model.requests[1])).not.toMatch(/历史线索|蓝色末班车|上车|待议/u);
  expect(body(next.model.requests[2])).toContain("F2");
  expect(body(next.model.requests[3])).toContain("璇拒绝蓝色末班车");
  expect(body(next.model.requests[3])).not.toContain("跨项目秘密");
});

it("hides invalidated nested conclusions and notes, holds the snapshot across edits and rejects stale rechecks", async () => {
  const { store, id, doc, model, send, chat } = fixture();
  const read = () =>
    toolCallEvents("read", "read_manuscript_range", { documentId: doc.id, startParagraph: 1, endParagraph: 1 });
  model.say(
    read,
    (r) =>
      toolCallEvents("f", "manage_context", {
        operations: [
          { op: "fold", ids: [material(r)], title: "旧结论", summary: "已经知情", note: "旧便签" },
          { op: "fold", ids: ["F1"], title: "上层旧结论", summary: "间接知道" }
        ]
      }),
    "已经知情"
  );
  await send("读信了吗");
  const a = store.saveDocument(doc.id, content("她读过信", "无关修改"), 1);
  model.say("换个话题");
  await send("光线？");
  expect(body(model.requests[3])).toContain("间接知道");
  const b = store.saveDocument(doc.id, content("她收起信", "无关修改"), a.revision);
  store.saveDocument(doc.id, content("她收起信", "另改一处"), b.revision);
  expect(model.requests.length).toBe(4);
  model.say(
    "只看文学",
    read,
    (r) =>
      toolCallEvents("update", "manage_context", {
        operations: [{ op: "summarize", id: "F1", ids: [material(r)], summary: "尚未拆信" }]
      }),
    () => {
      store.saveDocument(doc.id, content("她取出信", "另改一处"), 4);
      return text("无法依据这句确认");
    },
    "新一轮"
  );
  await send("文学作品");
  await send("现在呢");
  await send("又改了");
  const sent = body(model.requests[4]);
  expect(sent).toContain("lastModified=" + localTime(new Date(b.updatedAt)));
  expect(sent).toMatch(/上一轮.+现在.+正文.+\+\d+ -\d+/u);
  expect(sent).not.toMatch(/上层旧结论|间接知道|已经知情|旧便签|她收起信/u);
  expect(body(model.requests[6])).toContain("她收起信");
  expect(body(model.requests.at(-1)!)).toContain("原文已改");
  expect(chat.storage.view(id).state.folders[0].revision).toBe(1);
  expect(diffText(["甲", "乙"], ["乙"])).toBe("-1 字 旧第1段");
  expect(diffText(["甲"], ["乙"])).toBe("+1 -1 字 现第1段");
  expect(diffText(["甲"], ["<del>甲</del>"])).toBe("");
});

it("verifies library passages without loading manuscript and revokes removed sources", async () => {
  const { library, id, model, send, chat } = fixture();
  const draft = await prepareBook(
    "fiction.txt",
    Buffer.from("Le fauteuil reste vide."),
    new AbortController().signal,
    () => {}
  );
  const book = library.confirm(id, draft, draft.preview.fields);
  const read = { id: book.id, version: book.version, paragraph: 1 };
  model.say(
    () => toolCallEvents("s", "search_library", { query: "vide" }),
    () => toolCallEvents("r", "read_library", read),
    () => toolCallEvents("c", "cite_library", { ...read, quote: "reste vide" }),
    "空椅子 [资料1]"
  );
  const res = await send("如何写缺席");
  expect(res.turns[0].citations[0].text).toBe("reste vide");
  for (const r of model.requests) expect(body(r)).not.toContain("她读过信");
  library.remove(id, book);
  model.say(() => toolCallEvents("s", "search_context", { query: "vide" }), "已移除");
  await send("还在吗");
  expect(body(model.requests.at(-1)!)).not.toMatch(/fauteuil|空椅子/u);
  expect((await chat.command(id, { action: "list" })).turns[0].citations).toHaveLength(0);
});

it("deletes dependencies and scoped writes, preserves independent work and adopted notes exactly once", async () => {
  const { store, id, doc, model, chat, profiles, send } = fixture();
  const selection = { documentId: doc.id, from: 1, to: 5, quote: "她读过信" };
  model.say(
    (r) => toolCallEvents("a", "remember", { kind: "作者设想", text: "私密短语", sources: [author(r)] }),
    (r) => toolCallEvents("p", "remember", { kind: "画像候选", text: "私密短语", sources: [author(r)] }),
    () => toolCallEvents("n", "propose_annotation", { text: "留白" }),
    "好"
  );
  const res = await chat.command(id, { action: "send", text: "私密短语", selection });
  expect(store.getProject(id).annotations).toHaveLength(0);
  const cmd = { action: "adopt" as const, id: res.turns[0].cards[0].id };
  await Promise.all([chat.command(id, cmd), chat.command(id, cmd)]);
  expect(store.getMemoryDirectory(id).files).toHaveLength(2);
  expect(profiles.read(id).pendingCorrection).toHaveLength(1);
  await chat.command(id, { action: "delete", id: res.turns[0].id });
  expect(profiles.read(id).pendingCorrection).toHaveLength(0);
  expect(store.getMemoryDirectory(id).files).toHaveLength(1);
  expect(store.getProject(id).annotations).toHaveLength(1);
  model.say(() => toolCallEvents("s", "search_context", { query: "短语" }), "没找到");
  await send("上次呢");
  expect(body(model.requests.at(-1)!)).not.toMatch(/私密短语|上一轮/u);
  model.say(() => toolCallEvents("n", "propose_annotation", { text: "新卡" }), "可以");
  const stale = await chat.command(id, { action: "send", text: "标记", selection });
  store.saveDocument(doc.id, content("她收起信"), 1);
  await expect(chat.command(id, { action: "adopt", id: stale.turns.at(-1)!.cards[0].id })).rejects.toThrow("选段已改");
});

it("interrupts in-flight requests on clear, doesn't revive deleted work, retries a failed attempt once", async () => {
  const { chat, model, send, id } = fixture();
  let release!: () => void;
  model.say(async () => {
    await new Promise<void>((r) => {
      release = r;
    });
    return text("迟到");
  });
  const work = send("待删");
  await vi.waitFor(() => expect(release).toBeDefined());
  await chat.command(id, { action: "clear" });
  release();
  await work;
  expect(chat.storage.turns(id)).toHaveLength(0);
  model.say(() => {
    throw Error("离线");
  }, "恢复");
  const failed = await send("未回复");
  expect(failed.turns[0].status).toBe("failed");
  const retry = await chat.command(id, { action: "retry", id: failed.turns[0].id });
  expect(retry.turns).toHaveLength(1);
  expect(retry.turns[0]).toMatchObject({ attempt: 2, status: "done", answer: "恢复" });
});

it("aggregates newest known modification across manuscript, book and Memory, omitting partial dates", async () => {
  const { store, id, doc, library } = fixture();
  const add = async (value: string, replace?: { id: string; version: string }) => {
    const d = await prepareBook("one.txt", Buffer.from(value), new AbortController().signal, () => {});
    return library.confirm(id, d, d.preview.fields, replace);
  };
  const book = await add("Avant");
  const snapshot = () => new ChatSources(store.db, store.getProject(id), library, 0, 0, localTime());
  const initial = snapshot();
  const entries: Entry[] = [
    initial.ref("资料", book.id, 1),
    initial.ref("记忆", "MEMORY.md"),
    initial.ref("正文", doc.id, 1)
  ].map((ref, i) => ({
    id: "M" + i,
    at: localTime(),
    turn: "T",
    role: "tool",
    refs: [ref],
    text: "过期",
    depends: []
  }));
  const bench = new Workbench(emptyView(), entries, initial.check);
  entries.forEach((e) => bench.delivered.add(e.id));
  bench.apply([{ op: "fold", title: "旧标题", summary: "旧判断", ids: entries.map((e) => e.id) }], false);
  await add("Après", book);
  store.commitMemoryChanges({
    projectId: id,
    expectedGeneration: 1,
    mode: "interactive",
    changes: [{ operation: "update", path: "MEMORY.md", content: "New", expectedRevision: 1 }]
  });
  store.db.prepare("UPDATE library_books SET modified_at='2031-10-01T00:00:00.123Z' WHERE id=?").run(book.id);
  const changed = new Workbench(bench.view, entries, snapshot().check);
  expect(changed.state("F1").marker).toMatch(/资料已改、记忆已改 lastModified=2031/u);
  store.db.prepare("UPDATE library_books SET modified_at=NULL WHERE id=?").run(book.id);
  expect(new Workbench(bench.view, entries, snapshot().check).state("F1").marker).not.toContain("lastModified");
});

it.runIf(process.env.HOBBES_CHAT_LIVE === "1")(
  "samples a topic switch on synthetic material only",
  async () => {
    const provider = new DeepSeekChatAdapter({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-v4-flash",
      apiKey: process.env.DEEPSEEK_API_KEY!,
      maxRetries: 0,
      maxOutputTokens: 2048
    });
    const { send, store, id, doc, library } = fixture(":memory:", provider);
    for (const question of [
      "我决定让璇拒绝蓝色末班车，只回答收到。",
      "换个话题，给一个雨天的颜色词。",
      "回到我的决定，璇拒绝什么？用一句话。"
    ]) {
      const t = (await send(question)).turns.at(-1)!;
      expect(t.status, t.error).toBe("done");
      if (question.startsWith("回到")) expect(t.answer).toContain("末班车");
    }
    const draft = await prepareBook(
      "空椅子.txt",
      Buffer.from("Tous les matins, on laissait une tasse devant la chaise vide."),
      new AbortController().signal,
      () => {}
    );
    library.confirm(id, draft, draft.preview.fields);
    const reading = (
      await send("请在本项目《空椅子》里找 chaise，回读并引用原句，核验引文并用一句中文解释缺席感，别试写。")
    ).turns.at(-1)!;
    expect(reading.status, reading.error).toBe("done");
    expect(reading.citations.length).toBeGreaterThan(0);
    expect(reading.answer).toContain("[资料1]");
    expect(reading.answer).toMatch(/^> .*chaise vide/mu);
    expect(reading.answer).not.toMatch(/^> .*\[资料1\]/mu);
    const reply = (await send("请在聊天里试写一个下雨的句子，用不超过20字的中文。")).turns.at(-1)!;
    expect(reply.status, reply.error).toBe("done");
    expect(reply.answer).toBeTruthy();
    expect(store.getDocument(doc.id)).toEqual(doc);
  },
  120000
);
it.each([false, true])(
  "preempts routine work, protects the pending question and isolates deep recovery (failure=%s)",
  async (failure) => {
    const { chat, model, send, id } = fixture();
    const caps = model.capabilities();
    model.capabilities = () => ({ ...caps, contextWindow: 11000, maxOutputTokens: 1000 });
    const organize = (r: CanonicalRequest) => body(r).includes("只整理工作台");
    model.countTokens = async (r) => {
      const s = body(r);
      let n = 500;
      if (s.includes("最早的长材料")) n += 4000;
      if (!organize(r) && s.includes("常规触发")) n += 3000;
      if (!organize(r) && s.includes("待答问题")) n += 1510;
      if (organize(r)) n = 3800;
      return { inputTokens: n };
    };
    let release!: () => void;
    let stopped = false;
    model.say("早期回复", "中间回复", "继续交流", "最后回复", async (r, ctx) => {
      ctx.signal.addEventListener("abort", () => {
        stopped = true;
      });
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return toolCallEvents("old", "manage_context", {
        operations: [{ op: "visibility", id: author(r), level: "archive" }]
      });
    });
    await send("最早的长材料");
    await send("中间");
    await send("继续");
    await send("常规触发");
    await vi.waitFor(() => expect(release).toBeDefined());
    const version = chat.storage.view(id).version;
    const old = chat.storage.turns(id)[0].entries[0].id;
    model.say(
      () =>
        failure
          ? text("整理失败")
          : toolCallEvents("deep", "manage_context", {
              operations: [{ op: "fold", ids: [old], title: "前情", summary: "早期选择" }]
            }),
      "回答原问题"
    );
    const events: string[] = [];
    const result = await chat.command(id, { action: "send", text: "待答问题" }, (event) => events.push(event.phase));
    expect(stopped).toBe(true);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toContain("正在整理上下文");
    const tasks = model.requests.filter(organize);
    expect(tasks).toHaveLength(2);
    for (const r of tasks) {
      expect(body(r)).not.toContain("待答问题");
      expect(r.tools.map((t) => t.name)).not.toContain("propose_annotation");
      expect(r.tools.map((t) => t.name)).not.toContain("remember");
    }
    const last = body(model.requests.at(-1)!);
    expect(last.match(/待答问题/gu)).toHaveLength(1);
    expect(last).not.toMatch(/修改组|只整理工作台|整理失败/u);
    if (!failure) expect(last).toContain("早期选择");
    expect(result.turns.at(-1)?.answer).toBe("回答原问题");
    expect(chat.storage.view(id).version).toBe(version + 1);
  }
);
it("preserves pending input on overflow, never executes a truncation and recovers interrupted attempts", async () => {
  const path = disk();
  const a = fixture(path);
  a.model.countTokens = async () => ({ inputTokens: 1_000_000 });
  const overflow = await a.send("完整问题");
  expect(overflow.turns[0]).toMatchObject({ text: "完整问题", status: "failed" });
  expect(a.model.requests).toHaveLength(0);
  a.store.db.exec("UPDATE chat_turns SET state=json_set(state,'$.status','pending')");
  a.store.close();
  clean.pop();
  const b = fixture(path);
  expect(b.chat.storage.turns(b.id)[0].status).toBe("interrupted");
  expect(b.model.requests).toHaveLength(0);
});
it("paginates explicit attachments, denies write and discard, and reuses same-version reading", async () => {
  const { store, id, model, doc, chat } = fixture();
  const quote = "合成段落".repeat(3000);
  store.saveDocument(doc.id, content(quote, "独立原文"), 1);
  const read = () =>
    toolCallEvents(Math.random().toString(), "read_manuscript_range", {
      documentId: doc.id,
      startParagraph: 2,
      endParagraph: 2
    });
  model.say(
    read,
    read,
    () => toolCallEvents("x", "manage_context", { operations: [{ op: "discard", ids: ["M1"] }] }),
    () => toolCallEvents("y", "write_manuscript", { text: "禁止" }),
    "不改正文"
  );
  const result = await chat.command(id, {
    action: "send",
    selection: { documentId: doc.id, quote, from: 1, to: quote.length + 1 },
    text: "如何理解"
  });
  expect(result.turns[0].status).toBe("done");
  expect(body(model.requests[0])).toContain("next");
  expect(body(model.requests[0])).not.toContain(quote);
  expect(body(model.requests[2]).match(/独立原文/gu)).toHaveLength(1);
  expect(model.requests[3].messages.at(-1)).toMatchObject({ status: "error" });
  expect(model.requests[4].messages.at(-1)).toMatchObject({ status: "error" });
  expect(store.getDocument(doc.id)?.revision).toBe(2);
});

it("never restores archived recent entries or trusts missing, partial or unrelated replacement evidence", () => {
  const source = { kind: "正文" as const, key: "doc", version: "1", start: 1, end: 1 };
  const entries: Entry[] = ["M1", "M2", "U"].map((id) => ({
    id,
    role: id === "U" ? "user" : "tool",
    at: localTime(),
    turn: "T",
    depends: [],
    text: "必须隐藏",
    refs: id === "U" ? [] : [{ ...source, version: id.slice(1) }]
  }));
  let changed = false;
  const w = new Workbench(emptyView(), entries, (s) => ({
    status: changed && s.version === "1" ? "unknown" : "current"
  }));
  for (const e of entries) w.deliver(e.id);
  w.apply(
    [
      { op: "visibility", id: "U", level: "archive" },
      { op: "fold", ids: ["M1"], title: "子", summary: "旧" },
      { op: "fold", ids: ["F1"], title: "父", summary: "旧" }
    ],
    false
  );
  expect(JSON.stringify(w.visible(["U"]).out)).not.toContain("必须隐藏");
  changed = true;
  w.current.add("M2");
  const review = () => w.apply([{ op: "summarize", id: "F1", ids: ["M2"], summary: "新" }], false);
  expect(review).toThrow();
  changed = false;
  entries[1].refs[0].partial = true;
  expect(review).toThrow();
  delete entries[1].refs[0].partial;
  review();
  w.current.add("U");
  expect(w.state("F2").stale).toBe(true);
  expect(() => w.apply([{ op: "summarize", id: "F2", ids: ["U"], summary: "旧" }], false)).toThrow();
  w.deliver("F1");
  w.apply([{ op: "summarize", id: "F2", ids: ["F1"], summary: "新" }], false);
  expect(w.state("F2").stale).toBe(false);
});

it("keeps independent later user words but drops auto echoes and their search records after deletion", async () => {
  const { model, chat, id, send, store } = fixture();
  model.say(
    "蓝色秘密纸船不可用",
    "当时我说蓝色秘密纸船不可用",
    () => toolCallEvents("query", "search_context", { query: "纸船" }),
    "不再有依据"
  );
  const result = await send("蓝色秘密纸船不可用");
  await send("我另外要保留的原句");
  await chat.command(id, { action: "delete", id: result.turns[0].id });
  await send("后来呢");
  expect(body(model.requests.at(-1)!)).not.toContain("蓝色秘密");
  expect(body(model.requests.at(-1)!)).toContain("我另外要保留的原句");
  expect(store.db.prepare("SELECT count(*) n FROM chat_index WHERE body LIKE '%蓝色秘密%'").get()?.n).toBe(0);
});

it("binds auto memories to material revocation and preserves independent edits", async () => {
  const { library, model, chat, id, send, store } = fixture();
  const draft = await prepareBook("evidence.txt", Buffer.from("une citation"), new AbortController().signal, () => {});
  const book = library.confirm(id, draft, draft.preview.fields);
  model.say(
    () => toolCallEvents("r", "read_library", { id: book.id, version: book.version, paragraph: 1 }),
    (r) => toolCallEvents("w", "remember", { kind: "讨论假设", text: "与资料一起撤回", sources: [material(r)] }),
    "好",
    (r) => toolCallEvents("w", "remember", { kind: "作者设想", text: "独立记录", sources: [author(r)] }),
    "独立保留"
  );
  await send("查一下");
  await send("留个想法");
  expect(store.getMemoryDirectory(id).files).toHaveLength(3);
  library.remove(id, book);
  chat.revoke(id);
  const dir = store.getMemoryDirectory(id);
  expect(JSON.stringify(dir)).not.toContain("与资料一起撤回");
  const f = dir.files.find((f) => f.content.includes("独立记录"))!;
  store.commitMemoryChanges({
    projectId: id,
    mode: "author",
    expectedGeneration: dir.generation,
    changes: [{ operation: "update", path: f.path, content: "独立改过", expectedRevision: f.revision }]
  });
  await chat.command(id, { action: "clear" });
  expect(JSON.stringify(store.getMemoryDirectory(id))).toContain("独立改过");
});

it("compares book paragraphs and unchanged Memory by content; no implied chat embedding consent", async () => {
  const { library, id, store, model, send } = fixture();
  const embed = vi.fn(async () => {
    throw Error("offline");
  });
  library.setEmbedding({ model: "test", embed });
  library.setSemantic(id, true, "test");
  const book = async (value: string, replace?: { id: string; version: string }) => {
    const draft = await prepareBook("book.txt", Buffer.from(value), new AbortController().signal, () => {});
    return library.confirm(id, draft, draft.preview.fields, replace);
  };
  const one = await book("Une ligne\nAutre ligne");
  const snapshot = () => new ChatSources(store.db, store.getProject(id), library, 0, 0, localTime());
  const initial = snapshot(),
    a = initial.ref("资料", one.id, 1),
    m = initial.ref("记忆", "MEMORY.md");
  const two = await book("Une ligne\nNouveau", one);
  const dir = store.getMemoryDirectory(id);
  store.commitMemoryChanges({
    projectId: id,
    mode: "interactive",
    expectedGeneration: dir.generation,
    changes: [{ operation: "update", path: "MEMORY.md", expectedRevision: 1, content: dir.files[0].content }]
  });
  const current = snapshot();
  expect(current.check(a).status).toBe("current");
  expect(current.check(m).status).toBe("current");
  expect(current.ref("资料", two.id, 1).at).toBe(a.at);
  const search = () => toolCallEvents("s", "search_context", { query: "分离授权" });
  model.say("私聊备选", search, "本地结果", search, "断网仍可用");
  await send("分离授权");
  await send("找一下");
  expect(embed).not.toHaveBeenCalled();
  library.setChatSemantic(id, true, "test");
  await send("再找");
  expect(embed).toHaveBeenCalled();
  expect(model.requests.at(-1)!.messages.at(-1)).toMatchObject({ status: "ok" });
});
it("keeps a late retry as the last success and releases interactive admission before a stopped stream returns", async () => {
  const { chat, id, model, send, store, doc } = fixture();
  let release!: () => void,
    active = false;
  chat.cruise.beginInteractive = async () => {
    if (active) throw Error("occupied");
    active = true;
  };
  chat.cruise.endInteractive = () => {
    active = false;
  };
  model.say(
    async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      return text("过迟");
    },
    "另一次成功",
    "重试成功",
    "新消息"
  );
  const pending = send("原来的话");
  await vi.waitFor(() => expect(release).toBeDefined());
  const stopped = await chat.command(id, { action: "stop" });
  expect(active).toBe(false);
  await send("第二轮");
  release();
  await pending;
  store.saveDocument(doc.id, content("现在改了"), 1);
  await chat.command(id, { action: "retry", id: stopped.turns[0].id });
  await send("最后");
  expect(body(model.requests.at(-1)!)).toContain("无变化");
  expect(body(model.requests.at(-1)!)).not.toContain("过迟");
});

it("waits for the previous cruise admission to drain on immediate stop and retry", async () => {
  const { chat, model, id, send } = fixture();
  let release!: () => void,
    active = false,
    attempt = 0;
  chat.cruise.beginInteractive = async () => {
    if (active) throw Error("occupied");
    active = true;
    if (++attempt === 1)
      await new Promise<void>((r) => {
        release = r;
      });
  };
  chat.cruise.endInteractive = () => {
    active = false;
  };
  model.say("成功");
  const old = send("刚发");
  const stopped = await chat.command(id, { action: "stop" });
  const retry = chat.command(id, { action: "retry", id: stopped.turns[0].id });
  release();
  await old;
  expect((await retry).turns[0].answer).toBe("成功");
  expect(active).toBe(false);
  expect(model.requests).toHaveLength(1);
});
it("reads the entire paragraph after a partial selection", async () => {
  const { chat, model, id, doc } = fixture();
  model.say(
    () => toolCallEvents("read", "read_manuscript_range", { documentId: doc.id, startParagraph: 1, endParagraph: 1 }),
    "回答"
  );
  await chat.command(id, {
    action: "send",
    text: "整段",
    selection: { documentId: doc.id, quote: "读过", from: 2, to: 4 }
  });
  expect(JSON.stringify(model.requests[1].messages.at(-1))).toContain("她读过信");
});
it("omits archived quotations, resets titles on replacement and rejects organizer placeholders", () => {
  const w = new Workbench(
    emptyView(),
    ["U", "M", "stub"].map((id) => ({
      id,
      role: id === "U" ? "user" : "tool",
      at: "",
      turn: "T",
      refs: [],
      depends: [],
      text: id === "U" ? "私密旧题" : "",
      stub: id === "stub"
    })),
    () => ({ status: "current" })
  );
  for (const k of w.entries.keys()) w.deliver(k);
  expect(w.delivered.has("stub")).toBe(false);
  expect(w.describe("stub")).not.toHaveProperty("text");
  expect(() => w.apply([{ op: "fold", ids: ["stub"], title: "假", summary: "假" }], false)).toThrow();
  w.apply(
    [
      { op: "fold", ids: ["U"], quotes: ["U"], title: "私密旧题", summary: "概要" },
      { op: "visibility", id: "U", level: "archive" }
    ],
    false
  );
  expect(w.describe("F1")).toMatchObject({ quotes: [] });
  expect(w.visible([]).out[0]).toMatchObject({ quotes: [] });
  w.apply([{ op: "summarize", id: "F1", ids: ["M"], summary: "新" }], false);
  w.remove(new Set(["U"]));
  expect(JSON.stringify(w.visible([]).out)).not.toContain("私密旧题");
});
it("does not automatically hint archived original words even on an exact match", async () => {
  const { model, send } = fixture();
  model.say(
    (r) =>
      toolCallEvents("archive", "manage_context", {
        operations: [{ op: "visibility", id: author(r), level: "archive" }]
      }),
    "好",
    "继续"
  );
  await send("被归档的长句子");
  await send("被归档的长句子");
  expect(body(model.requests.at(-1)!)).not.toContain(author(model.requests[0]));
});
