import type { JsonValue } from "../shared/json";

export type DeveloperLogSource = "runtime" | "scheduler" | "reasoning";

export type DeveloperLogEvent = {
  id: string;
  occurredAt: string;
  source: DeveloperLogSource;
  kind: string;
  summary: string;
  projectId?: string;
  invocationId?: string;
  requestId?: string;
  level: "info" | "warning" | "error";
  detail?: JsonValue;
};

export type DeveloperLogSnapshot = {
  available: boolean;
  events: DeveloperLogEvent[];
};
