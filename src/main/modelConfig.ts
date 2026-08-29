import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { AgentError } from "../agent/AgentError";
import type { ModelGateway, ModelRequest, ModelStep } from "../agent/ModelGateway";
import { OpenAICompatibleModel, type OpenAICompatibleConfig } from "../agent/OpenAICompatibleModel";

const configSchema = z.object({
  provider: z.string().trim().min(1),
  baseURL: z.url(),
  model: z.string().trim().min(1),
  apiKey: z.string().trim().min(1),
  maxRetries: z.number().int().min(0).max(2).optional()
}).strict();

export interface ModelConfigSource {
  load(): Promise<OpenAICompatibleConfig>;
}

export class FileModelConfigSource implements ModelConfigSource {
  constructor(readonly path: string) {}

  async load(): Promise<OpenAICompatibleConfig> {
    let info;
    try {
      info = await stat(this.path);
    } catch (cause) {
      throw new AgentError("provider", `Model config not found at ${this.path}`, false, { cause });
    }
    if (!info.isFile()) throw new AgentError("provider", `Model config path is not a file: ${this.path}`);
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new AgentError("provider", `Model config permissions are too broad at ${this.path}; run chmod 600`);
    }
    let value: unknown;
    try {
      value = JSON.parse(await readFile(this.path, "utf8"));
    } catch (cause) {
      throw new AgentError("provider", `Model config is not valid JSON at ${this.path}`, false, { cause });
    }
    const result = configSchema.safeParse(value);
    if (!result.success) {
      const fields = [...new Set(result.error.issues.map((issue) => issue.path.join(".") || "config"))].join(", ");
      throw new AgentError("provider", `Model config has invalid fields at ${this.path}: ${fields}`);
    }
    return result.data;
  }
}

export class UnavailableModel implements ModelGateway {
  constructor(private readonly cause: AgentError) {}

  async next(request: ModelRequest): Promise<ModelStep> {
    void request;
    throw this.cause;
  }
}

export async function createConfiguredModel(source: ModelConfigSource): Promise<ModelGateway> {
  try {
    return new OpenAICompatibleModel(await source.load());
  } catch (cause) {
    return new UnavailableModel(
      cause instanceof AgentError ? cause : new AgentError("provider", "Could not load the local model configuration", false, { cause })
    );
  }
}
