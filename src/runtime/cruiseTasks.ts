import { z } from "zod";
import { PROJECT_CONTEXT_CONTRIBUTOR_IDS } from "./projectContext";
import { memoryInstructions, memoryToolGrants } from "./memoryInstructions";
import { manuscriptReadingInstructions } from "./manuscriptInstructions";
import { defineSchema } from "./schema";
import type { TaskProfile, ToolGrant } from "./types";

const inputSchema = defineSchema("1", z.object({}).strict());
const resultSchema = defineSchema("1", z.object({}).strict());

export type MemoryMaintenanceResult = Record<string, never>;

const readGrants: readonly ToolGrant[] = [
  grant("get_manuscript_stats", "manuscript:read"),
  grant("get_chapter_stats", "manuscript:read"),
  grant("read_full_manuscript", "manuscript:read"),
  grant("read_chapter", "manuscript:read"),
  grant("read_manuscript_range", "manuscript:read"),
  grant("search_manuscript", "manuscript:read"),
  grant("read_annotations", "author-annotations:read"),
  grant("read_story_info", "story-info:read")
];

export const memoryMaintenanceTask: TaskProfile<Record<string, never>, MemoryMaintenanceResult> = {
  id: "cruise-memory-maintenance",
  version: "2",
  input: inputSchema,
  objective: "安静地维护 Hobbes 对当前作品的整体 Memory。核对最新作者工作区，纠正、合并、删除或补充真正会在未来任务中有用的长期理解。",
  instructions: [
    { id: "scope", text: "这是一次有界的整体 Memory 维护。先检查 Memory 目录元数据并读取必要文件，再按需读取已保存的活动正文、StoryInfo 和活动作者批注。不要读取废稿、recovery、其他项目或未保存编辑缓冲。可以充分阅读与理解，只维护值得长期保留的信息。" },
    { id: "maintenance", text: "整个任务属于一个 Invocation。可以在私有 workspace 中修改多个相关 Memory 文件，但必须通过一次原子 commit_memory_changes 提交。没有需要修改的内容时，调用 commit_memory_changes 得到 no-changes，然后结束。冲突被 deferred 或持久化失败时不要继续尝试。" },
    { id: "no-todos", text: "绝对不要把待确认、待追问、以后询问作者、任务 TODO 或流程占位符保存进 Memory，也不要用“未决”“待定”等标题或分类保留这些内容。允许保存有具体内容和依据的不确定观察，但要在观察本身中说明不确定性。无法形成完整理解时宁可不写。" },
    { id: "completion", text: "完成一次提交或明确 no-changes/deferred/failed 后，立即单独调用主要结束工具。不得自行循环、安排下一次任务或声称应用状态。" },
    manuscriptReadingInstructions,
    memoryInstructions
  ],
  context: {
    contributors: [PROJECT_CONTEXT_CONTRIBUTOR_IDS.storyInfo],
    availableSources: ["manuscript", "story-info", "author-annotations", "project-memory"]
  },
  tools: [...readGrants, ...memoryToolGrants()],
  primaryTerminal: {
    name: "finish_memory_maintenance",
    description: "在 Memory 提交结果明确后结束这次有界维护调用。",
    input: resultSchema
  },
  providerRequirements: ["native-tools", "required-tool-choice"],
  activityMappingKey: "cruise-memory-maintenance",
  turns: { maxToolTurns: 64, maxTerminalAttempts: 8, proseResponse: "finalize" }
};

function grant(toolName: string, access: ToolGrant["access"][number]): ToolGrant {
  return { toolName, access: [access], allowedEffects: ["none"] };
}
