import type { SemanticCompactionInput } from "./contextCompaction";
import { contextTool } from "./contextTool";
import { withoutPrivateContinuation } from "./modelHistory";
import { toolRejection } from "./runtimeTools";
import { RuntimeError } from "./runtimeError";
import type {
  CanonicalMessage, CanonicalRequest, ProviderCapabilities, RuntimeComponents,
  TaskProfile, ToolCallBlock, ToolDefinition
} from "./types";

export function taskPrompt<Input, Result>(task: TaskProfile<Input, Result>): string {
  return [
    task.objective,
    ...task.instructions.map((section) => section.text),
    ...(task.tools.length ? ["不要仅为满足协议而调用无关工具。"] : []),
    `只能通过调用 ${task.primaryTerminal.name} 完成任务，并且必须单独调用这个主要结束工具。结果准备好后直接调用它，不要另行返回文字回答。`
  ].join("\n\n");
}

export function taskRequest<Input, Result>(
  task: TaskProfile<Input, Result>,
  { provider, tools, contextMode }: Pick<RuntimeComponents, "provider" | "tools" | "contextMode">,
  { invocationId, requestId, messages }: Pick<CanonicalRequest, "invocationId" | "requestId" | "messages">,
  requireTerminal: boolean
): CanonicalRequest {
  const capabilities = provider.capabilities(provider.model);
  assertProviderRequirements(task.providerRequirements, capabilities);
  const grantedTools = requireTerminal
    ? []
    : tools.filter(tool => {
      const grant = task.tools.find(g => g.toolName === tool.name);
      return grant && !toolRejection(tool,grant);
    }).map(providerTool);
  if (!requireTerminal && contextMode === "folding" && task.tools.length) grantedTools.push(contextTool);
  return {
    invocationId,
    requestId,
    model: provider.model,
    messages,
    tools: grantedTools,
    primaryTerminal: {
      name: task.primaryTerminal.name,
      description: task.primaryTerminal.description,
      inputSchema: task.primaryTerminal.input.jsonSchema()
    },
    toolChoice: requireTerminal ? { specific: task.primaryTerminal.name } : "required",
    maxOutputTokens: capabilities.maxOutputTokens
  };
}

function assertProviderRequirements(requirements: readonly string[], capabilities: ProviderCapabilities): void {
  for (const requirement of requirements) {
    const met = requirement === "native-tools" ? capabilities.nativeTools
      : requirement === "parallel-tool-calls" ? capabilities.parallelToolCalls
        : requirement === "mixed-text-and-tool-blocks" ? capabilities.mixedTextAndToolBlocks
          : requirement === "streaming-tool-arguments" ? capabilities.streamingToolArguments
            : requirement === "reasoning-blocks" ? capabilities.reasoningBlocks
              : requirement === "required-tool-choice"
                ? capabilities.toolChoice.has("required") || capabilities.toolChoiceFallback?.required === "auto"
                : false;
    if (!met) throw new RuntimeError("validation", `Provider capability requirement is not met: ${requirement}`);
  }
}

function providerTool(tool: ToolDefinition<unknown, unknown>) {
  return { name: tool.name, description: tool.description, inputSchema: tool.input.jsonSchema() };
}

export function compactionRequest(
  input: SemanticCompactionInput,
  requestId: string,
  model: string,
  capabilities: ProviderCapabilities,
  ids: { next(): string }
): CanonicalRequest {
  return {
    invocationId: input.invocationId,
    requestId,
    model,
    messages: [
      { id: ids.next(), role: "system", content: [{ type: "text", text: input.prompt }] },
      {
        id: ids.next(),
        role: "user",
        content: [{ type: "text", text: JSON.stringify({
          manifest: input.manifest,
          history: input.messages.map(withoutPrivateContinuation)
        }) }]
      }
    ],
    tools: [],
    primaryTerminal: {
      name: "return_context_summary",
      description: "返回本次完整历史的中文语义摘要。",
      inputSchema: {
        type: "object",
        properties: { summary: { type: "string", minLength: 1 } },
        required: ["summary"],
        additionalProperties: false
      }
    },
    toolChoice: { specific: "return_context_summary" },
    maxOutputTokens: Math.min(4_096, capabilities.maxOutputTokens)
  };
}

export function readSummary(message: Extract<CanonicalMessage, { role: "assistant" }>): string {
  const calls = message.content.filter((block): block is ToolCallBlock => block.type === "tool_call");
  const prose = message.content.some((block) => block.type === "text" && block.text.trim().length > 0);
  if (prose || calls.length !== 1 || calls[0].toolName !== "return_context_summary") {
    throw new RuntimeError("provider-contract", "上下文压缩必须且只能调用 return_context_summary");
  }
  const value = calls[0].parsedInput;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || typeof value.summary !== "string" || !value.summary.trim()
    || [...value.summary].length > 32_000 || Object.keys(value).some((key) => key !== "summary")) {
    throw new RuntimeError("provider-contract", "上下文压缩返回了无效摘要");
  }
  return value.summary;
}
