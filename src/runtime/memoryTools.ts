import { z } from "zod";
import type { MemoryService } from "../app/memory/MemoryService";
import { EMPTY_MEMORY_INDEX, MEMORY_INDEX_PATH, memoryByteLength } from "../domain/memoryFiles";
import { claimInputs, decisionInput, readingHistory } from "../domain/memoryClaims";
import { DomainError } from "../shared/domainError";
import { bindClaims } from "./memoryEvidence";
import { defineSchema } from "./schema";
import type { ToolContext, ToolDefinition } from "./types";

const emptyInput = defineSchema("1", z.object({}).strict());
const pathInput = defineSchema("2", z.object({
  historyFor: z.string().min(1).max(64).optional().describe("仅在研究旧读法时填写判断编号，历史读法不能作为当前事实"),
  path: z.string().min(1).max(240),
  view: z.enum(["base", "latest", "staged"]).optional()
}).strict());
const claims = claimInputs.optional().describe(
  "新增或更新判断。id 为文件内稳定的英文小写短名，text 是修改后记忆中的唯一原句。sources 只引用已读材料，paragraph 为正文段号，memory 用文件路径和判断编号。"
);
const writeInput = defineSchema("2", z.object({ path: z.string().min(1).max(240), content: z.string(), claims }).strict());
const editInput = defineSchema("3", z.object({
  decision: decisionInput.optional().describe("按编号确认、更正、遗忘判断或清除旧读法。与普通文本编辑二选一。"),
  claims,
  path: z.string().min(1).max(240),
  edits: z.array(z.object({
    oldText: z.string().min(1),
    newText: z.string(),
    replaceAll: z.boolean().optional()
  }).strict()).max(1_000).optional().describe("仅更新判断依据时可以传空数组，并提供相应判断和新来源。")
}).strict().refine(input => input.decision
  ? !input.edits && !input.claims
  : !!input.edits?.length || !!input.claims?.length));
const deleteInput = defineSchema("1", z.object({ path: z.string().min(1).max(240) }).strict());

const sourceVersion = z.object({ source: z.string(), id: z.string(), revision: z.number().int().nonnegative() }).strict();
const reviewQueue = z.strictObject({
  total: z.number().int().positive(), next: z.array(z.strictObject({
    key: z.string(), level: z.number().int().nonnegative(), dependents: z.number().int().nonnegative()
  })).max(8)
}).optional();
const listOutput = defineSchema("4", z.object({
  reviewQueue,
  status: z.literal("ok"),
  memoryState: z.enum(["empty", "available"]),
  message: z.string(),
  generation: z.number().int().positive(),
  files: z.array(z.object({
    needsReview: z.number().int().positive().optional(),
    path: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
    type: z.string().optional(),
    bytes: z.number().int().nonnegative(),
    revision: z.number().int().positive().optional(),
    updatedAt: z.string()
  }).strict()),
  authority: z.enum(["project-memory", "ai-inference"]),
  sourceVersions: z.array(sourceVersion)
}).strict());
const readOutput = defineSchema("4", z.object({
  historyAvailable: z.array(z.string()).optional(),
  pastReadings: readingHistory.optional(),
  claims: claimInputs.optional(),
  review: z.array(z.object({ id: z.string(), reason: z.string() }).strict()).optional(),
  status: z.enum(["found", "missing", "empty"]),
  memoryState: z.enum(["empty", "available"]),
  message: z.string(),
  path: z.string(),
  view: z.enum(["base", "latest", "staged"]),
  content: z.string().optional(),
  revision: z.number().int().positive().optional(),
  generation: z.number().int().positive(),
  authority: z.enum(["project-memory", "ai-inference"]),
  sourceVersions: z.array(sourceVersion)
}).strict());
const stageOutput = defineSchema("2", z.object({
  reviewQueue,
  status: z.literal("staged"),
  path: z.string(),
  operation: z.enum(["create", "replace", "edit", "delete"]),
  bytes: z.number().int().nonnegative().optional()
}).strict());
const commitOutput = defineSchema("1", z.union([
  z.object({ status: z.literal("committed"), generation: z.number().int().positive(), changedFiles: z.array(z.string()) }).strict(),
  z.object({ status: z.literal("no-changes"), generation: z.number().int().positive(), changedFiles: z.array(z.string()) }).strict(),
  z.object({
    status: z.literal("conflict"),
    conflictId: z.string().min(1),
    generation: z.number().int().positive(),
    conflictCount: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    retryAllowed: z.union([z.literal(true), z.literal("important-only")]),
    message: z.string(),
    files: z.array(z.object({
      path: z.string(),
      expectedRevision: z.number().int().positive().optional(),
      currentRevision: z.number().int().positive().optional(),
      reason: z.enum(["content-changed", "file-created", "file-deleted", "directory-changed"])
    }).strict()),
    requiredNextAction: z.literal("resolve-memory-conflict")
  }).strict(),
  z.object({
    status: z.literal("deferred"),
    conflictCount: z.literal(4),
    retryAllowed: z.literal(false),
    committed: z.literal(false),
    message: z.string()
  }).strict(),
  z.object({
    status: z.literal("failed"),
    code: z.literal("memory-persistence-failed"),
    retryAllowed: z.literal(false),
    committed: z.literal(false),
    message: z.string()
  }).strict()
]));

export function createMemoryTools(service: MemoryService): ToolDefinition<unknown, unknown>[] {
  return [
    tool("list_memory_files", "列出当前项目虚拟 Memory 文件的有界元数据，并在整个 Memory 为空时明确说明。", emptyInput, listOutput, "read", async (_input, context) => {
      const directory = service.list(context.invocationId, context.project.projectId);
      const analysis = context.memoryEvidence?.analyze(directory);
      const staged = service.hasAnyStaged(context.invocationId, context.project.projectId);
      const memoryState = service.isEmpty(context.invocationId, context.project.projectId) ? "empty" : "available";
      return listOutput.parse({
        reviewQueue: analysis?.queue,
        status: "ok",
        memoryState,
        message: memoryState === "empty"
          ? "项目 Memory 为空，没有既有主题记忆，不必反复寻找。若已有值得保存的新信息，可读取 MEMORY.md 和必要的目标路径，再创建主题并同步索引。"
          : "项目 Memory 包含内容。只读取与当前任务相关的主题文件。",
        generation: directory.generation,
        files: directory.files.map((file) => ({
          needsReview: analysis?.file(file.path).review.length || undefined,
          path: file.path,
          name: file.name,
          description: file.description,
          type: file.type,
          bytes: file.byteLength,
          revision: file.revision > 0 ? file.revision : undefined,
          updatedAt: file.updatedAt
        })),
        authority: staged ? "ai-inference" : "project-memory",
        sourceVersions: [
          { source: "project-memory-directory", id: context.project.projectId, revision: directory.generation },
          ...directory.files.filter((file) => file.revision > 0).map((file) => ({
            source: "project-memory-file",
            id: `${context.project.projectId}:${file.path}`,
            revision: file.revision
          }))
        ]
      });
    }),
    tool("read_memory_file", "读取一个 Memory 文件；默认 staged，base 为本次快照，latest 仅在提交冲突后用于冲突文件。empty 表示没有既有主题记忆；仍可为保存已产生的新信息读取索引或目标路径。", pathInput, readOutput, "read", async (raw, context) => {
      const input = pathInput.parse(raw);
      const view = input.view ?? "staged";
      const file = service.read(context.invocationId, context.project.projectId, input.path, view);
      const historyAvailable = file?.claims?.filter(c => c.history?.length).map(c => c.id);
      const pastReadings = input.historyFor ? file?.claims?.find(c => c.id === input.historyFor)?.history ?? [] : undefined;
      const details = file?.claims?.length && context.memoryEvidence
        ? context.memoryEvidence.review(service.forReview(context.invocationId, context.project.projectId, view))(input.path)
        : undefined;
      const staged = view === "staged" && service.hasStaged(context.invocationId, context.project.projectId, input.path);
      const memoryState = service.isEmpty(context.invocationId, context.project.projectId, view) ? "empty" : "available";
      const status = file
        ? memoryState === "empty" && input.path === MEMORY_INDEX_PATH ? "empty" : "found"
        : "missing";
      return readOutput.parse({
        historyAvailable: historyAvailable?.length ? historyAvailable : undefined,
        pastReadings,
        ...details,
        status,
        memoryState,
        message: memoryState === "empty"
          ? "项目 Memory 确实为空，没有可寻找的既有主题记忆。若已有值得保存的新信息，可读取 MEMORY.md 和必要的目标路径后创建主题并同步索引；已经读取的索引无需重复读取。"
          : details?.review.length ? "部分判断的依据发生变化，请核对后再使用。"
            : file ? "已找到 Memory 文件。" : "这个 Memory 文件不存在。",
        path: input.path,
        view,
        content: memoryState === "empty" && input.path === MEMORY_INDEX_PATH ? EMPTY_MEMORY_INDEX : file?.content,
        revision: file && file.revision > 0 ? file.revision : undefined,
        generation: service.generation(context.invocationId, context.project.projectId, view),
        authority: staged ? "ai-inference" : "project-memory",
        sourceVersions: staged
          ? []
          : file
            ? [{ source: "project-memory-file", id: `${context.project.projectId}:${input.path}`, revision: file.revision }]
            : [{ source: "project-memory-directory", id: context.project.projectId, revision: service.generation(context.invocationId, context.project.projectId, view) }]
      });
    }),
    tool("write_memory_file", "暂存一个虚拟 Memory Markdown 文件的创建或替换。MEMORY.md 只能是简洁的链接索引；实质记忆应写入主题文件。", writeInput, stageOutput, "stage", async (raw, context) => {
      const input = writeInput.parse(raw);
      const operation = service.write(context.invocationId, context.project.projectId, input.path, input.content, bindClaims(input.claims, context));
      return stageOutput.parse({ status: "staged", path: input.path, operation, bytes: memoryByteLength(input.content) });
    }),
    tool("edit_memory_file", "对已读的 Memory 文件暂存精确文本编辑，或按判断编号提交一项复核决定。不要把实质记忆内容写入 MEMORY.md 索引。", editInput, stageOutput, "stage", async (raw, context) => {
      const input = editInput.parse(raw);
      const { invocationId, project: { projectId }, memoryEvidence } = context;
      const content = input.decision
        ? service.decide(invocationId, projectId, input.path, input.decision, source => {
          if (!memoryEvidence) throw new DomainError("memory-no-snapshot", "缺少核对判断所需的作品快照。");
          return memoryEvidence.resolve(source);
        })
        : service.edit(invocationId, projectId, input.path, input.edits ?? [], bindClaims(input.claims, context));
      const queue = input.decision && memoryEvidence
        ? memoryEvidence.analyze(service.forReview(invocationId, projectId, "staged")).queue : undefined;
      return stageOutput.parse({ status: "staged", path: input.path, operation: "edit", bytes: memoryByteLength(content), reviewQueue: queue });
    }),
    tool("delete_memory_file", "暂存删除一个 Memory 主题文件。不得删除 MEMORY.md。", deleteInput, stageOutput, "stage", async (raw, context) => {
      const input = deleteInput.parse(raw);
      service.delete(context.invocationId, context.project.projectId, input.path);
      return stageOutput.parse({ status: "staged", path: input.path, operation: "delete" });
    }),
    tool("commit_memory_changes", "原子提交全部已暂存的 Memory 变更，或返回有界的冲突恢复结果。", emptyInput, commitOutput, "commit", async (_input, context) => {
      return service.commit(context.invocationId, context.project.projectId);
    })
  ] as ToolDefinition<unknown, unknown>[];
}

function tool<Input, Output>(
  name: string,
  description: string,
  input: ReturnType<typeof defineSchema<Input>>,
  output: ReturnType<typeof defineSchema<Output>>,
  kind: "read" | "stage" | "commit",
  run: (input: Input, context: ToolContext) => Promise<Output>
): ToolDefinition<Input, Output> {
  return {
    name,
    version: "1",
    description,
    input,
    output,
    access: kind === "read" ? ["project-memory:read"] : ["project-memory:write"],
    effect: kind === "read" ? "none" : kind === "stage" ? "local-transient" : "local-durable",
    authority: kind === "read" ? "observe" : "suggest",
    approval: "never",
    parallelSafety: kind === "read" ? "parallel-safe" : "sequential",
    idempotency: kind === "commit" ? "non-idempotent" : "idempotent",
    repeatability: kind === "commit" ? "single-use-by-domain" : "repeatable",
    evidenceAuthority: (output) => {
      if (output && typeof output === "object" && "authority" in output) {
        const authority = (output as { authority?: unknown }).authority;
        if (authority === "project-memory" || authority === "ai-inference") return authority;
      }
      return kind === "read" ? "project-memory" : "ai-inference";
    },
    activity: {
      key: kind === "read" ? "project-memory.read" : "project-memory.stage",
      resourceType: "project-memory"
    },
    run
  };
}
