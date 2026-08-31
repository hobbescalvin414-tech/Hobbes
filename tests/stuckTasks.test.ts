import { describe, expect, it } from "vitest";
import { stuckNoteTask, stuckQuestionTask } from "../src/runtime/stuckTasks";

describe("Stuck task profiles", () => {
  it("keeps search out of the first turn and tells the writing partner to stop after bounded reading", () => {
    expect(stuckQuestionTask.tools.map((grant) => grant.toolName)).toEqual([
      "get_manuscript_stats",
      "read_full_manuscript",
      "read_chapter",
      "read_manuscript_range",
      "read_annotations",
      "read_story_info"
    ]);
    expect(stuckQuestionTask.tools.map((grant) => grant.toolName)).not.toContain("search_manuscript");

    const prompt = [stuckQuestionTask.objective, ...stuckQuestionTask.instructions.map((item) => item.text)].join("\n");
    expect(prompt).toContain("写作伙伴");
    expect(prompt).toContain("平实直接的语言");
    expect(prompt).toContain("至多调用一次规模统计");
    expect(prompt).toContain("一次正文读取");
    expect(prompt).toContain("一次相关批注读取");
    expect(prompt).toContain("必须立即停止探索");
  });

  it("uses the second turn only to propose a marginal note", () => {
    expect(stuckNoteTask.tools).toEqual([]);
    expect(stuckNoteTask.primaryTerminal.name).toBe("propose_marginal_note");
    expect(stuckNoteTask.primaryTerminal.input.parse({ note: "这里的停顿让离开的犹豫更清楚。" }))
      .toEqual({ note: "这里的停顿让离开的犹豫更清楚。" });
    expect(() => stuckNoteTask.primaryTerminal.input.parse({ intent: "改写为项目意图" })).toThrow();
  });
});
