import type { Document } from "../domain/document";
import type { TextAnchor } from "../domain/annotation";
import type { Store } from "../storage/Store";
import type { JsonObject, JsonValue } from "../shared/json";
import { AgentError, abortError } from "./AgentError";

export type ToolCall = {
  id: string;
  name: string;
  input: JsonValue;
  inputError?: string;
};

export type ToolResult = {
  id: string;
  name: string;
  output: JsonValue;
};

export type ToolContext = {
  store: Pick<Store, "listAnnotations" | "getProjectMemory">;
  document: Document;
  anchor: TextAnchor;
};

export type ToolRunContext = ToolContext & {
  signal: AbortSignal;
  deadline: number;
};

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: JsonObject;
  maxCalls?: number;
};

export type Tool = ToolDefinition & {
  capability: string;
  parseInput(input: JsonValue): JsonValue;
  run(input: JsonValue, context: ToolRunContext): JsonValue | Promise<JsonValue>;
};

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  add(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool already exists: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
  }

  definitions(allowed: string[], capabilities: string[]): ToolDefinition[] {
    return allowed.map((name) => {
      const tool = this.getAllowed(name, allowed, capabilities);
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        maxCalls: tool.maxCalls
      };
    });
  }

  async run(
    call: ToolCall,
    allowed: string[],
    capabilities: string[],
    context: ToolRunContext
  ): Promise<ToolResult> {
    if (context.signal.aborted) throw abortError(context.signal);
    if (Date.now() >= context.deadline) throw new AgentError("deadline", "Task deadline exceeded");
    const tool = this.getAllowed(call.name, allowed, capabilities);
    let input: JsonValue;
    try {
      input = tool.parseInput(call.input);
    } catch (cause) {
      if (cause instanceof AgentError) throw cause;
      const detail = cause instanceof Error ? cause.message : "input did not match the tool schema";
      throw new AgentError("tool", `Invalid input for ${call.name}: ${detail}`, false, { cause });
    }
    try {
      return { id: call.id, name: call.name, output: await tool.run(input, context) };
    } catch (cause) {
      if (cause instanceof AgentError) throw cause;
      throw new AgentError("tool", `Tool failed: ${call.name}`, false, { cause });
    }
  }

  private getAllowed(name: string, allowed: string[], capabilities: string[]): Tool {
    if (!allowed.includes(name)) throw new AgentError("tool", `Tool is not allowed: ${name}`);
    const tool = this.tools.get(name);
    if (!tool) throw new AgentError("tool", `Tool not found: ${name}`);
    if (!capabilities.includes(tool.capability)) {
      throw new AgentError("tool", `Tool capability is not allowed: ${tool.capability}`);
    }
    return tool;
  }
}
