import { describe, expect, it } from "vitest";
import { MEMORY_INSTRUCTIONS_VERSION, MEMORY_TOOL_NAMES } from "../src/runtime/memoryInstructions";
import { stuckNoteTask, stuckQuestionTask } from "../src/runtime/stuckTasks";

describe("Stuck task profiles", () => {
  it("keeps search out of the first turn while permitting sufficient manuscript reading", () => {
    expect(stuckQuestionTask.tools.map((grant) => grant.toolName)).toEqual([
      "get_manuscript_stats",
      "get_chapter_stats",
      "read_full_manuscript",
      "read_chapter",
      "read_manuscript_range",
      "read_annotations",
      "read_story_info",
      "read_graph",
      "read_reader_notes",
      ...MEMORY_TOOL_NAMES
    ]);
    expect(stuckQuestionTask.tools.map((grant) => grant.toolName)).not.toContain("search_manuscript");

    const prompt = [stuckQuestionTask.objective, ...stuckQuestionTask.instructions.map((item) => item.text)].join("\n");
    expect(prompt).toContain("写作伙伴");
    expect(prompt).toContain("平实直接的语言");
    expect(prompt).toContain("不要吝啬使用上下文");
    expect(prompt).toContain("按需重读");
    expect(prompt).not.toContain("一次正文读取");
    expect(prompt).not.toContain("至多调用一次");
    expect(stuckQuestionTask.context.contributors).not.toContain("ProjectMemoryContext");
  });

  it("lets both turns maintain Memory without changing their primary terminal action", () => {
    expect(stuckNoteTask.tools.map((grant) => grant.toolName)).toEqual(MEMORY_TOOL_NAMES);
    expect(stuckNoteTask.primaryTerminal.name).toBe("propose_marginal_note");
    expect(stuckNoteTask.primaryTerminal.input.parse({ note: "这里的停顿让离开的犹豫更清楚。" }))
      .toEqual({ note: "这里的停顿让离开的犹豫更清楚。" });
    expect(() => stuckNoteTask.primaryTerminal.input.parse({ intent: "改写为项目意图" })).toThrow();
  });

  it("keeps optional Memory maintenance subordinate to the interaction", () => {
    for (const task of [stuckQuestionTask, stuckNoteTask]) {
      const memory = task.instructions.find((section) => section.id === `memory-v${MEMORY_INSTRUCTIONS_VERSION}`);
      expect(memory?.text).toContain("按需读写项目 Memory");
      expect(memory?.text).toContain("当前作者输入 > 已保存的 StoryInfo 和作者批注 > 当前正文证据 > 项目记忆 > 本次调用中的 AI 推断");
      expect(memory?.text).toContain("写入前必须读取");
      expect(memory?.text).toContain("commit_memory_changes");
      expect(memory?.text).toContain("维护失败不影响主要结果");
      expect(task.instructions.find((section) => section.id === "completion")?.text)
        .toContain("立即调用主要结束工具");
      expect(task.turns).toEqual({ maxToolTurns: 32, maxTerminalAttempts: 8, proseResponse: "finalize" });
    }
  });
});
