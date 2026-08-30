import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { AgentError } from "../agent/AgentError";
import type { ModelGateway, ModelRequest, ModelStep } from "../agent/ModelGateway";
import { OpenAICompatibleModel, type OpenAICompatibleConfig } from "../agent/OpenAICompatibleModel";
import { DeepSeekChatAdapter, OpenAICompatibleChatAdapter, deepSeekCapabilities } from "../runtime/deepSeekProvider";
import type { CanonicalRequest, ProviderAdapter, ProviderCallContext, ProviderCapabilities, ProviderEvent } from "../runtime/types";

const configSchema = z.object({
  provider: z.string().trim().min(1),
  baseURL: z.url(),
  model: z.string().trim().min(1),
  apiKey: z.string().trim().min(1),
  maxRetries: z.number().int().min(0).max(2).optional(),
  runtimeCapabilities: z.object({
    nativeTools: z.boolean(),
    toolChoice: z.array(z.enum(["auto", "required", "specific", "none"])).min(1),
    strictJsonSchema: z.enum(["unsupported", "best-effort", "enforced"]),
    parallelToolCalls: z.boolean(),
    mixedTextAndToolBlocks: z.boolean(),
    streamingToolArguments: z.boolean(),
    nativeToolError: z.boolean(),
    systemRole: z.enum(["system", "developer", "separate"]),
    reasoningBlocks: z.boolean(),
    promptCaching: z.boolean(),
    responseResume: z.boolean(),
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    usage: z.object({
      input: z.boolean(), output: z.boolean(), cacheRead: z.boolean(), cacheWrite: z.boolean(), cost: z.boolean()
    }).strict()
  }).strict().optional()
}).strict();

type RuntimeModelConfig = OpenAICompatibleConfig & {
  runtimeCapabilities?: z.infer<typeof configSchema>["runtimeCapabilities"];
};

export interface ModelConfigSource {
  load(): Promise<RuntimeModelConfig>;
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

class UnavailableProvider implements ProviderAdapter {
  readonly id = "unavailable";
  readonly model = "unavailable";

  constructor(private readonly cause: AgentError) {}

  capabilities(): ProviderCapabilities {
    return deepSeekCapabilities();
  }

  async countTokens(): Promise<{ inputTokens: number }> {
    return { inputTokens: 0 };
  }

  async *stream(_request: CanonicalRequest, context: ProviderCallContext): AsyncIterable<ProviderEvent> {
    context.usage.addRequest();
    yield { type: "transport-error", error: { code: "provider", message: this.cause.message, retryable: false } };
  }
}

export async function createConfiguredRuntimeProvider(source: ModelConfigSource): Promise<ProviderAdapter> {
  try {
    const config = await source.load();
    if (config.provider.toLocaleLowerCase() === "deepseek") return new DeepSeekChatAdapter(config);
    if (!config.runtimeCapabilities) {
      return new UnavailableProvider(new AgentError(
        "provider",
        "Non-DeepSeek OpenAI-compatible providers require explicit runtimeCapabilities"
      ));
    }
    return new OpenAICompatibleChatAdapter({
      ...config,
      capabilities: {
        ...config.runtimeCapabilities,
        toolChoice: new Set(config.runtimeCapabilities.toolChoice)
      }
    });
  } catch (cause) {
    return new UnavailableProvider(
      cause instanceof AgentError ? cause : new AgentError("provider", "Could not load the local model configuration", false, { cause })
    );
  }
}
