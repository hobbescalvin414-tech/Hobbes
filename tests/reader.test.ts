import { expect, it } from "vitest";
import { ReaderService } from "../src/app/reader";
import { AgentRuntime, FakeProvider, toolCallEvents } from "../src/runtime";
import { SqliteStore } from "../src/storage/SqliteStore";

it("keeps struck wording out of reading pages, old diffs and saved snapshots", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const snapshot = store.createProject({ template: "single", projectTitle: "回头" });
    const reader = new ReaderService(store.story);
    const provider = new FakeProvider(["初读", "续读", "重读"].map(notes =>
      toolCallEvents(notes, "save_reading_notes", { notes })));
    const runtime = new AgentRuntime({
      provider, tools: reader.tools, contextContributors: [reader.context], executionJournal: store
    });
    const marks: { type: string }[] = [];
    snapshot.documents[0].content.value = { type: "doc", content: [{ type: "paragraph", content: [
      { type: "text", text: "他" }, { type: "text", text: "没有", marks }, { type: "text", text: "回头。" }
    ] }] };
    await reader.start(runtime, snapshot, false);
    expect(JSON.stringify(provider.requests[0].messages)).toContain("他没有回头。");
    marks.push({ type: "strike" });
    expect(reader.get(snapshot)?.changed).toBe(true);
    await reader.start(runtime, snapshot, false);
    expect(reader.get(snapshot)).toMatchObject({ notes: "续读", changed: false });
    expect(JSON.stringify(store.story.getReader(snapshot.project.id)?.manuscript)).not.toContain("没有");
    await reader.start(runtime, snapshot, true);
    for (const request of provider.requests.slice(1)) {
      const messages = JSON.stringify(request.messages);
      expect(messages).toContain("他回头。");
      expect(messages).not.toMatch(/没有|<del>/);
    }
  } finally {
    store.close();
  }
});

it.each(["legacy", "chapters"])("omits trashed titles and text when continuing a %s snapshot", async (format) => {
  const store = new SqliteStore(":memory:");
  try {
    const snapshot = store.createProject({ template: "chapters", projectTitle: "续读" });
    const current = snapshot.documents[0];
    current.title = "雨后";
    current.content.value = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "雨停了。" }] }] };
    store.story.saveReader(snapshot.project.id, {
      notes: "在等天晴。", readAt: "2026-01-01", progress: "已读",
      manuscript: format === "legacy" ? "# 废弃章名\n废弃原文\n# 雨后\n乌云" : [
        { id: "removed", title: "废弃章名", revision: 1, text: "废弃原文" },
        { id: current.id, title: current.title, revision: 1, text: "乌云" }
      ]
    });
    const reader = new ReaderService(store.story);
    const provider = new FakeProvider([toolCallEvents("update", "save_reading_notes", { notes: "天晴了。" })]);
    await reader.start(new AgentRuntime({
      provider, tools: reader.tools, contextContributors: [reader.context], executionJournal: store
    }), snapshot, false);
    const messages = JSON.stringify(provider.requests[0].messages);
    expect(messages).not.toMatch(/废弃章名|废弃原文/);
    expect(messages).toContain("在等天晴。");
    expect(messages).toContain("雨停了。");
    if (format === "chapters") expect(messages).toContain("乌云");
    expect(reader.get(snapshot)?.changed).toBe(false);
  } finally {
    store.close();
  }
});

it("isolates reading pages, revisits edits and resets only the reader on restart", async () => {
  const store = new SqliteStore(":memory:");
  const snapshot = store.createProject({ template: "single", projectTitle: "作者私下的标题" });
  snapshot.storyInfo.description = "结局提示";
  const setText = (...lines: string[]) => {
    snapshot.documents[0].content.value = { type: "doc", content: lines.map(text => ({
      type: "paragraph", content: [{ type: "text", text }]
    })) };
  };
  const reader = new ReaderService(store.story);
  const provider = new FakeProvider(["猜测", "初读", "删掉旧文", "有改动", "读到续文", "重读"].map(notes =>
    toolCallEvents(notes, "save_reading_notes", { notes })));
  const runtime = new AgentRuntime({
    provider, tools: reader.tools, contextContributors: [reader.context], executionJournal: store
  });
  try {
    setText("风".repeat(6000), "一个秘密");
    await reader.start(runtime, snapshot, false);
    expect(provider.requests[0].tools).toEqual([]);
    expect(JSON.stringify(provider.requests[0].messages)).not.toMatch(/一个秘密|结局提示|作者私下的标题/);
    expect(JSON.stringify(provider.requests[1].messages)).toContain("猜测");
    setText("雨停了", "一个秘密", "明天再来");
    expect(reader.get(snapshot)?.changed).toBe(true);
    await reader.start(runtime, snapshot, false);
    const edit = JSON.stringify(provider.requests.slice(2, 4).map(request => request.messages));
    expect(edit).toContain("旧文已删");
    expect(edit).toContain("雨停了");
    expect(edit).not.toContain("明天再来");
    expect(reader.get(snapshot)).toMatchObject({ notes: "读到续文", changed: false });
    await reader.start(runtime, snapshot, true);
    expect(JSON.stringify(provider.requests[5].messages)).not.toContain("读到续文");
    expect(reader.get(snapshot)?.notes).toBe("重读");
  } finally {
    store.close();
  }
});

it("reports a chapter deletion even when the remaining text is unchanged", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const snapshot = store.createProject({ template: "chapters", projectTitle: "续读" });
    const { id, title, revision } = snapshot.documents[0];
    store.story.saveReader(snapshot.project.id, {
      notes: "待续", readAt: "2026-01-01", progress: "已读",
      manuscript: [
        { id, title, revision, text: "" },
        { id: "removed", title: "废弃标题", revision: 1, text: "废弃内容" }
      ]
    });
    const reader = new ReaderService(store.story);
    const provider = new FakeProvider([toolCallEvents("update", "save_reading_notes", { notes: "已修正" })]);
    await reader.start(new AgentRuntime({
      provider, tools: reader.tools, contextContributors: [reader.context], executionJournal: store
    }), snapshot, false);
    const messages = JSON.stringify(provider.requests[0].messages);
    expect(messages).toContain("原第 2 章已删");
    expect(messages).not.toContain("废弃");
    expect(reader.get(snapshot)).toMatchObject({ notes: "已修正", changed: false });
  } finally {
    store.close();
  }
});
