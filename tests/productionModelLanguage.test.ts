import { describe, expect, it } from "vitest";
import { MemoryService } from "../src/app/memory/MemoryService";
import { MemoryStore } from "../src/storage/MemoryStore";
import { createMemoryTools } from "../src/runtime/memoryTools";
import { createProjectReadTools } from "../src/runtime/projectContext/readTools";
import { createStoreProjectReader } from "../src/runtime/projectContext/data";
import { memoryMaintenanceTask } from "../src/runtime/cruiseTasks";
import { stuckNoteTask, stuckQuestionTask } from "../src/runtime/stuckTasks";
import { CONTEXT_COMPACTION_PROMPT } from "../src/runtime/contextCompaction";
import type { ToolContext } from "../src/runtime/types";

const allowedTechnicalWords = new Set([
  "ai", "base", "commit", "contentref", "deferred", "empty", "evidence", "failed", "hobbes", "id",
  "invocation", "json", "latest", "list", "markdown", "md", "memory", "memorystate", "no", "no-changes", "oldtext",
  "project", "provider", "read", "recovery", "replaceall", "runtime", "schema", "staged", "status", "storyinfo",
  "todo", "workspace"
]);

function expectChineseNaturalLanguage(text: string): void {
  expect(text).toMatch(/\p{Script=Han}/u);
  const words = text.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? [];
  const unexpected = words.filter((word) => {
    const normalized = word.toLowerCase();
    return !allowedTechnicalWords.has(normalized)
      && !normalized.includes("_")
      && !normalized.endsWith("-md");
  });
  expect(unexpected, `模型可见自然语言仍含未允许的英文：${text}`).toEqual([]);
}

describe("production model language", () => {
  it("keeps production task instructions and terminal descriptions in Chinese", () => {
    for (const task of [stuckQuestionTask, stuckNoteTask, memoryMaintenanceTask]) {
      expectChineseNaturalLanguage(task.objective);
      task.instructions.forEach((section) => expectChineseNaturalLanguage(section.text));
      expectChineseNaturalLanguage(task.primaryTerminal.description);
    }
  });

  it("keeps production tool descriptions in Chinese", () => {
    const store = new MemoryStore();
    const memory = new MemoryService(store);
    const tools = [
      ...createProjectReadTools(createStoreProjectReader(store)),
      ...createMemoryTools(memory)
    ];
    tools.forEach((tool) => expectChineseNaturalLanguage(tool.description));
  });

  it("keeps the semantic compaction prompt in Chinese", () => {
    expectChineseNaturalLanguage(CONTEXT_COMPACTION_PROMPT);
  });

  it("keeps built-in Memory result guidance in Chinese", async () => {
    const store = new MemoryStore();
    const project = store.openProject();
    const memory = new MemoryService(store);
    memory.open({ invocationId: "invocation", projectId: project.project.id, mode: "interactive" });
    const tools = new Map(createMemoryTools(memory).map((tool) => [tool.name, tool]));
    const context: ToolContext = {
      invocationId: "invocation",
      requestId: "request",
      signal: new AbortController().signal,
      deadline: Date.now() + 1_000,
      project: {
        projectId: project.project.id,
        currentDocumentId: project.documents[0].id,
        currentDocumentRevision: project.documents[0].revision
      }
    };

    const listed = await tools.get("list_memory_files")!.run({}, context) as { message: string };
    const read = await tools.get("read_memory_file")!.run({ path: "MEMORY.md" }, context) as {
      message: string;
      content?: string;
    };
    expectChineseNaturalLanguage(listed.message);
    expectChineseNaturalLanguage(read.message);
    expect(read.content).toBe("# 项目 Memory\n");
  });
});
