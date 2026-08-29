import type { JsonValue } from "../shared/json";
import type { ToolCall, ToolDefinition } from "./ToolRegistry";

export type ModelMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; toolCalls: ToolCall[] }
  | { role: "tool"; callId: string; name: string; content: JsonValue; isError?: boolean };

export type ModelUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  providerRequests: number;
};

export type ModelProvenance = {
  provider: string;
  model: string;
  responseId?: string;
};

export type ModelRequest = {
  task: {
    id: string;
    version: number;
    promptVersion: string;
    schemaVersion: string;
  };
  messages: ModelMessage[];
  tools: ToolDefinition[];
  requireToolCall: boolean;
  maxOutputTokens: number;
  signal: AbortSignal;
  deadline: number;
};

type ModelStepBase = {
  message: Extract<ModelMessage, { role: "assistant" }>;
  usage: ModelUsage;
  provenance: ModelProvenance;
  finishReason: string;
};

export type ModelStep =
  | (ModelStepBase & { type: "tools"; calls: ToolCall[] })
  | (ModelStepBase & { type: "done"; output: JsonValue });

export interface ModelGateway {
  readonly identity?: { provider: string; model: string };
  next(request: ModelRequest): Promise<ModelStep>;
}
