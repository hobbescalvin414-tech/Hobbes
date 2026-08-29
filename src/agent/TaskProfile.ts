import type { JsonObject, JsonValue } from "../shared/json";

export type TaskLimits = {
  maxSteps: number;
  maxToolCalls: number;
  maxTimeMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
};

export type TaskProfile<Output> = {
  id: string;
  version: number;
  promptVersion: string;
  schemaVersion: string;
  prompt: string;
  tools: string[];
  outputSchema: JsonObject;
  limits: TaskLimits;
  capabilities: string[];
  parseOutput(value: JsonValue): Output;
};
