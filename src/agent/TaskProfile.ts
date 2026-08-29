import type { JsonValue } from "../shared/json";

export type TaskLimits = {
  maxSteps: number;
  maxTimeMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
};

export type TaskProfile<Output> = {
  id: string;
  prompt: string;
  tools: string[];
  limits: TaskLimits;
  permissions: {
    readDocument: true;
    writeDocument: false;
  };
  save: "confirmed-intent-only";
  parseOutput(value: JsonValue): Output;
};
