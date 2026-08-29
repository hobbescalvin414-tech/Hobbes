import type { JsonObject, JsonValue } from "../shared/json";

export type TaskLimits = {
  maxExplorationSteps: number;
  maxToolCalls: number;
  maxRepairAttempts: number;
  maxTimeMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
};

export type CompletionTool<Output> = {
  name: string;
  description: string;
  inputSchema: JsonObject;
  parseInput(value: JsonValue): Output;
};

export type TaskProfile<Output> = {
  id: string;
  version: number;
  promptVersion: string;
  schemaVersion: string;
  prompt: string;
  tools: string[];
  completionTool: CompletionTool<Output>;
  limits: TaskLimits;
  capabilities: string[];
};
