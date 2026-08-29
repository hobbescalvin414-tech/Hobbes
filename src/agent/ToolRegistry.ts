import type { Document } from "../domain/document";
import type { TextAnchor } from "../domain/annotation";
import type { Store } from "../storage/Store";
import type { TaskProfile } from "./TaskProfile";
import type { JsonValue } from "../shared/json";

export type ToolCall = {
  id: string;
  name: string;
  input: JsonValue;
};

export type ToolResult = {
  id: string;
  name: string;
  output: JsonValue;
};

export type ToolContext = {
  store: Pick<Store, "listAnnotations">;
  document: Document;
  anchor: TextAnchor;
};

export type Tool = {
  name: string;
  permission: keyof TaskProfile<unknown>["permissions"];
  run(input: JsonValue, context: ToolContext): JsonValue;
};

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  add(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool already exists: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
  }

  run(
    call: ToolCall,
    allowed: string[],
    permissions: TaskProfile<unknown>["permissions"],
    context: ToolContext
  ): ToolResult {
    if (!allowed.includes(call.name)) {
      throw new Error(`Tool is not allowed: ${call.name}`);
    }
    const tool = this.tools.get(call.name);
    if (!tool) {
      throw new Error(`Tool not found: ${call.name}`);
    }
    if (!permissions[tool.permission]) {
      throw new Error(`Tool permission is not allowed: ${tool.permission}`);
    }
    return { id: call.id, name: call.name, output: tool.run(call.input, context) };
  }
}
