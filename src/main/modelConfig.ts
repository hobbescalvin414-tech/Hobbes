import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { DeepSeekChatAdapter, OpenAICompatibleChatAdapter, deepSeekCapabilities, type ProviderReasoningLog } from "../runtime/deepSeekProvider";
import { resolveDeepSeekLimits } from "../runtime/modelLimits";
import type { CanonicalRequest, ProviderAdapter, ProviderCallContext, ProviderCapabilities, ProviderEvent } from "../runtime/types";

const capabilitySchema = z.object({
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
}).strict().refine((value) => value.maxOutputTokens < value.contextWindow, {
  message: "maxOutputTokens must be smaller than contextWindow",
  path: ["maxOutputTokens"]
});

const configSchema = z.object({
  provider: z.string().trim().min(1),
  baseURL: z.url(),
  model: z.string().trim().min(1),
  apiKey: z.string().trim().min(1),
  maxRetries: z.number().int().min(0).max(5).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  runtimeCapabilities: capabilitySchema.optional()
}).strict().superRefine((value, context) => {
  const isDeepSeek = value.provider.toLocaleLowerCase() === "deepseek";
  if (isDeepSeek) {
    try { resolveDeepSeekLimits(value.model, value.contextWindow, value.maxOutputTokens); }
    catch {
      context.addIssue({ code: "custom", message: "Invalid or unknown model limits", path: ["contextWindow", "maxOutputTokens"] });
    }
    return;
  }
  const resolvedContextWindow = value.contextWindow;
  const resolvedMaxOutputTokens = value.maxOutputTokens;
  if (resolvedContextWindow !== undefined && resolvedMaxOutputTokens !== undefined
    && resolvedMaxOutputTokens >= resolvedContextWindow) {
    context.addIssue({
      code: "custom",
      message: "maxOutputTokens must be smaller than contextWindow",
      path: ["maxOutputTokens"]
    });
  }
});

export type RuntimeModelConfig = {
  provider: string;
  baseURL: string;
  model: string;
  apiKey: string;
  maxRetries?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
  runtimeCapabilities?: z.infer<typeof configSchema>["runtimeCapabilities"];
};

class ModelConfigurationError extends Error {}

export interface ModelConfigSource {
  load(): Promise<RuntimeModelConfig>;
}

export class FileModelConfigSource implements ModelConfigSource {
  constructor(readonly path: string) {}

  async load(): Promise<RuntimeModelConfig> {
    let info;
    try {
      info = await stat(this.path);
    } catch (cause) {
      throw new ModelConfigurationError(`Model config not found at ${this.path}`, { cause });
    }
    if (!info.isFile()) throw new ModelConfigurationError(`Model config path is not a file: ${this.path}`);
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new ModelConfigurationError(`Model config permissions are too broad at ${this.path}; run chmod 600`);
    }
    let value: unknown;
    try {
      value = JSON.parse(await readFile(this.path, "utf8"));
    } catch (cause) {
      throw new ModelConfigurationError(`Model config is not valid JSON at ${this.path}`, { cause });
    }
    const result = configSchema.safeParse(value);
    if (!result.success) {
      const fields = [...new Set(result.error.issues.map((issue) => issue.path.join(".") || "config"))].join(", ");
      throw new ModelConfigurationError(`Model config has invalid fields at ${this.path}: ${fields}`);
    }
    return result.data;
  }
}

class UnavailableProvider implements ProviderAdapter {
  readonly id = "unavailable";
  readonly model = "unavailable";

  constructor(private readonly cause: Error) {}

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

export async function createConfiguredRuntimeProvider(
  source: ModelConfigSource,
  options: { reasoningLog?: ProviderReasoningLog } = {}
): Promise<ProviderAdapter> {
  try {
    const config = await source.load();
    if (config.provider.toLocaleLowerCase() === "deepseek") {
      return new DeepSeekChatAdapter({ ...config, reasoningLog: options.reasoningLog });
    }
    if (!config.runtimeCapabilities) {
      return new UnavailableProvider(new ModelConfigurationError(
        "Non-DeepSeek OpenAI-compatible providers require explicit runtimeCapabilities"
      ));
    }
    return new OpenAICompatibleChatAdapter({
      ...config,
      capabilities: {
        ...config.runtimeCapabilities,
        contextWindowSource: "configured",
        toolChoice: new Set(config.runtimeCapabilities.toolChoice)
      }
    });
  } catch (cause) {
    return new UnavailableProvider(
      cause instanceof Error ? cause : new ModelConfigurationError("Could not load the local model configuration")
    );
  }
}
