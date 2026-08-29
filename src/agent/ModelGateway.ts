import type { ToolCall, ToolResult } from "./ToolRegistry";
import type { JsonValue } from "../shared/json";

export type ModelRequest = {
  taskId: string;
  prompt: string;
  input: JsonValue;
  tools: string[];
  toolResults: ToolResult[];
};

export type ModelStep =
  | { type: "tools"; calls: ToolCall[] }
  | { type: "done"; output: JsonValue };

export interface ModelGateway {
  next(request: ModelRequest): Promise<ModelStep>;
}
