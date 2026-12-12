import { z } from "zod";
import type { ProjectData } from "../domain/project";
import type { ReaderNotes } from "../shared/story";
import { defineSchema } from "./schema";
import type { ContextContributor, TaskProfile, ToolDefinition } from "./types";

const input = defineSchema("1", z.object({ notes: z.string(), page: z.string() }).strict());
const result = defineSchema("1", z.object({ notes: z.string() }).strict());

export const readerContext: ContextContributor = {
  id: "reader-page",
  version: "1",
  async contribute(raw) {
    const { notes, page } = input.parse(raw);
    return [
      { kind: "阅读笔记", authority: "ai-inference", content: notes },
      { kind: "本页", authority: "manuscript", content: page }
    ];
  }
};

export const readerTask: TaskProfile<ReturnType<typeof input.parse>, { notes: string }> = {
  id: "reader",
  version: "1",
  input,
  objective: "像一位正在追读小说的普通读者，读完本页，整理自己的 Markdown 阅读笔记。",
  instructions: [
    { id: "notes", text: "笔记是你下次阅读时唯一的记忆，可自由增删改写。记下打动你或让你走神的地方、猜测和看法的变化，保留有意思的误读。不必评稿或给建议。" },
    { id: "changes", text: "遇到前文改动时，区分旧文与新文，想想这会怎样改变你的感受。" }
  ],
  context: { contributors: [readerContext.id], availableSources: ["manuscript", "reader-notes"] },
  tools: [],
  primaryTerminal: {
    name: "save_reading_notes",
    description: "交回整理后的完整阅读笔记。",
    input: result
  },
  providerRequirements: ["native-tools", "required-tool-choice"],
  activityMappingKey: "reader",
  turns: { maxToolTurns: 1, maxTerminalAttempts: 8, proseResponse: "finalize" }
};

export function readerNotesTool(get: (snapshot: ProjectData) => ReaderNotes | null): ToolDefinition<unknown, ReaderNotes | null> {
  return {
    name: "read_reader_notes",
    version: "1",
    description: "查看一位模拟读者的笔记、阅读时间和进度。changed 表示此后正文有变动。",
    input: defineSchema("1", z.object({}).strict()),
    output: defineSchema("1", z.object({
      notes: z.string(), readAt: z.string(), progress: z.string(), changed: z.boolean()
    }).nullable()),
    access: ["reader:read"],
    effect: "none",
    authority: "observe",
    approval: "never",
    parallelSafety: "parallel-safe",
    idempotency: "idempotent",
    repeatability: "repeatable",
    evidenceAuthority: () => "ai-inference",
    async run(_, { project }) {
      return project.snapshot?.project.id === project.projectId ? get(project.snapshot) : null;
    }
  };
}
