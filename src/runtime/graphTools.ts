import { z } from "zod";
import type { GraphService } from "../app/graphService";
import { DomainError } from "../shared/domainError";
import { defineSchema } from "./schema";
import type { ToolContext, ToolDefinition, ToolGrant } from "./types";

const kind = z.enum(["characters", "plot"]);
const links = z.record(z.string(), z.array(z.object({
  documentId: z.string(),
  paragraph: z.number().int().positive()
}).strict()));
const graph = z.object({ kind, source: z.string(), links }).strict();
const read = z.object({ kind }).strict();
const write = graph.partial({ links: true });
const edit = z.object({
  kind,
  edits: z.array(z.object({ oldText: z.string().min(1), newText: z.string() }).strict()),
  links: links.optional()
}).strict();
const status = z.object({ status: z.string() });

export const graphReadGrant: ToolGrant = { toolName: "read_graph", access: ["graph:read"], allowedEffects: ["none"] };
export const graphWriteGrants: ToolGrant[] = [
  { toolName: "write_graph", access: ["graph:write"], allowedEffects: ["local-transient"] },
  { toolName: "edit_graph", access: ["graph:write"], allowedEffects: ["local-transient"] },
  { toolName: "commit_graph_changes", access: ["graph:write"], allowedEffects: ["local-durable"] }
];

export function createGraphTools(service: GraphService): ToolDefinition<unknown, unknown>[] {
  return [
    tool(graphReadGrant, "读人物关系图 characters 或情节图 plot，优先返回暂存稿。", read, graph.nullable(),
      async ({ kind }, context) => service.read(context, kind)),
    tool(graphWriteGrants[0], "暂存整张 Mermaid 图。links 按节点 ID 关联正文段落。", write, status,
      (input, context) => service.stage(context, { ...input, links: input.links ?? {} })),
    tool(graphWriteGrants[1], "按顺序精确替换图中唯一匹配的文本。links 只更新给出的节点，空数组解除关联。", edit, status,
      async ({ kind, edits, links }, context) => {
        const current = service.read(context, kind);
        if (!current) throw new DomainError("graph-missing", "请先用 write_graph 建图。");
        let source = current.source;
        for (const { oldText, newText } of edits) {
          const index = source.indexOf(oldText);
          if (index < 0 || index !== source.lastIndexOf(oldText)) {
            throw new DomainError("graph-match", `请提供唯一匹配的原文：${oldText}`);
          }
          source = source.slice(0, index) + newText + source.slice(index + oldText.length);
        }
        return service.stage(context, { kind, source, links: { ...current.links, ...links } });
      }),
    tool(graphWriteGrants[2], "一起提交暂存的图。", z.object({}).strict(), status,
      async (_, context) => service.commit(context))
  ] as ToolDefinition<unknown, unknown>[];
}

function tool<Input, Output>(
  grant: ToolGrant, description: string, input: z.ZodType<Input>, output: z.ZodType<Output>,
  run: (input: Input, context: ToolContext) => Promise<Output>
): ToolDefinition<Input, Output> {
  const reading = grant === graphReadGrant;
  return {
    name: grant.toolName,
    version: "1",
    description,
    input: defineSchema("1", input),
    output: defineSchema("1", output),
    access: grant.access,
    effect: grant.allowedEffects[0],
    authority: reading ? "observe" : "suggest",
    approval: "never",
    parallelSafety: "sequential",
    idempotency: reading ? "idempotent" : "non-idempotent",
    repeatability: "repeatable",
    evidenceAuthority: () => "ai-inference",
    activity: { key: reading ? "graph.read" : "graph.write", resourceType: "graph" },
    run
  };
}
