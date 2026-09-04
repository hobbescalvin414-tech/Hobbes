import { z } from "zod";
import type { MemoryService } from "../app/memory/MemoryService";
import { MEMORY_INDEX_PATH, memoryByteLength } from "../domain/memoryFiles";
import { defineSchema } from "./schema";
import type { ToolContext, ToolDefinition } from "./types";

const emptyInput = defineSchema("1", z.object({}).strict());
const pathInput = defineSchema("1", z.object({
  path: z.string().min(1).max(240),
  view: z.enum(["base", "latest", "staged"]).optional()
}).strict());
const writeInput = defineSchema("1", z.object({ path: z.string().min(1).max(240), content: z.string() }).strict());
const editInput = defineSchema("1", z.object({
  path: z.string().min(1).max(240),
  edits: z.array(z.object({
    oldText: z.string().min(1),
    newText: z.string(),
    replaceAll: z.boolean().optional()
  }).strict()).min(1).max(1_000)
}).strict());
const deleteInput = defineSchema("1", z.object({ path: z.string().min(1).max(240) }).strict());

const sourceVersion = z.object({ source: z.string(), id: z.string(), revision: z.number().int().nonnegative() }).strict();
const listOutput = defineSchema("2", z.object({
  status: z.literal("ok"),
  memoryState: z.enum(["empty", "available"]),
  message: z.string(),
  generation: z.number().int().positive(),
  files: z.array(z.object({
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
const readOutput = defineSchema("2", z.object({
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
const stageOutput = defineSchema("1", z.object({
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
    tool("list_memory_files", "List bounded metadata for the current project's virtual Memory files and explicitly report when the entire Memory is empty.", emptyInput, listOutput, "read", async (_input, context) => {
      const directory = service.list(context.invocationId, context.project.projectId);
      const staged = service.hasAnyStaged(context.invocationId, context.project.projectId);
      const memoryState = service.isEmpty(context.invocationId, context.project.projectId) ? "empty" : "available";
      return listOutput.parse({
        status: "ok",
        memoryState,
        message: memoryState === "empty"
          ? "Project Memory is empty. There are no topic memories to read. Do not repeat Memory list or read calls in this invocation."
          : "Project Memory contains entries. Read only the topic files relevant to the current task.",
        generation: directory.generation,
        files: directory.files.map((file) => ({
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
    tool("read_memory_file", "Read one Memory file from the base, latest conflict, or staged view. An empty status means the entire Memory is empty, not that another file should be tried.", pathInput, readOutput, "read", async (raw, context) => {
      const input = pathInput.parse(raw);
      const view = input.view ?? "staged";
      const file = service.read(context.invocationId, context.project.projectId, input.path, view);
      const staged = view === "staged" && service.hasStaged(context.invocationId, context.project.projectId, input.path);
      const memoryState = service.isEmpty(context.invocationId, context.project.projectId, view) ? "empty" : "available";
      const status = file
        ? memoryState === "empty" && input.path === MEMORY_INDEX_PATH ? "empty" : "found"
        : "missing";
      return readOutput.parse({
        status,
        memoryState,
        message: memoryState === "empty"
          ? "Project Memory is empty, not merely unread. There are no topic memories to find; do not repeat Memory reads in this invocation."
          : file ? "Memory file found." : "This Memory file does not exist.",
        path: input.path,
        view,
        content: file?.content,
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
    tool("write_memory_file", "Stage creation or replacement of one virtual Memory Markdown file. MEMORY.md is only a concise linked index; put substantive memories in topic files.", writeInput, stageOutput, "stage", async (raw, context) => {
      const input = writeInput.parse(raw);
      const operation = service.write(context.invocationId, context.project.projectId, input.path, input.content);
      return stageOutput.parse({ status: "staged", path: input.path, operation, bytes: memoryByteLength(input.content) });
    }),
    tool("edit_memory_file", "Stage exact text edits to one previously read Memory file. Do not place substantive memory content in the MEMORY.md index.", editInput, stageOutput, "stage", async (raw, context) => {
      const input = editInput.parse(raw);
      const content = service.edit(context.invocationId, context.project.projectId, input.path, input.edits);
      return stageOutput.parse({ status: "staged", path: input.path, operation: "edit", bytes: memoryByteLength(content) });
    }),
    tool("delete_memory_file", "Stage deletion of one topic Memory file. MEMORY.md cannot be deleted.", deleteInput, stageOutput, "stage", async (raw, context) => {
      const input = deleteInput.parse(raw);
      service.delete(context.invocationId, context.project.projectId, input.path);
      return stageOutput.parse({ status: "staged", path: input.path, operation: "delete" });
    }),
    tool("commit_memory_changes", "Atomically commit all staged Memory changes, or return a bounded conflict-recovery result.", emptyInput, commitOutput, "commit", async (_input, context) => {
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
