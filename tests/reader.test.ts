import { expect, it } from "vitest";
import { ReaderService } from "../src/app/reader";
import { AgentRuntime, FakeProvider, toolCallEvents } from "../src/runtime";
import { SqliteStore } from "../src/storage/SqliteStore";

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
