import type { ModelProvider, ProviderOption } from "../../shared/modelSettings";

export type ModelProfile = {
  version: string;
  contextWindow: number;
  maxInputTokens?: number;
  /** Admission ceiling; when outputLimitSource is application-budget this is not a claimed model maximum. */
  maxOutputTokens: number;
  defaultOutputTokens: number;
  reasoningMode: string;
  outputLimitSource: "official-model-limit" | "application-budget";
  source: string;
};

const version = "2026-09-24.1";
const profile = (contextWindow: number, maxOutputTokens: number, reasoningMode: string, source: string, outputLimitSource: ModelProfile["outputLimitSource"] = "official-model-limit"): ModelProfile => ({
  version, contextWindow, maxOutputTokens, defaultOutputTokens: Math.min(8192, maxOutputTokens), reasoningMode, source, outputLimitSource
});
const deepseek = profile(1_000_000, 384_000, "thinking", "https://api-docs.deepseek.com/quick_start/pricing");
const profiles: Record<ModelProvider, Record<string, ModelProfile>> = {
  deepseek: {
    "deepseek-v4-pro": { ...deepseek, defaultOutputTokens: 64_000 },
    "deepseek-v4-flash": { ...deepseek, defaultOutputTokens: 64_000 },
    "deepseek-flash": { ...deepseek, defaultOutputTokens: 64_000 },
    "deepseek-chat": profile(128_000, 64_000, "legacy", "https://api-docs.deepseek.com/quick_start/pricing"),
    "deepseek-reasoner": profile(128_000, 64_000, "legacy-thinking", "https://api-docs.deepseek.com/quick_start/pricing")
  },
  openai: {
    "gpt-5.6-sol": { ...profile(1_050_000, 128_000, "medium", "https://developers.openai.com/api/docs/models/gpt-5.6-sol"), maxInputTokens: 922_000 },
    "gpt-5.6-terra": { ...profile(1_050_000, 128_000, "medium", "https://developers.openai.com/api/docs/models/gpt-5.6-terra"), maxInputTokens: 922_000 },
    "gpt-6-astra": { ...profile(1_050_000, 128_000, "medium", "https://developers.openai.com/api/docs/models/gpt-6-astra"), maxInputTokens: 922_000 }
  },
  anthropic: { "claude-sonnet-5": profile(1_000_000, 128_000, "adaptive", "https://platform.claude.com/docs/en/models/sonnet-5/overview") },
  // The public catalog establishes 1M input; its output ceiling is not published on that page.
  // Keep an explicit application ceiling pending account-specific verification, never invent the vendor limit.
  qwen: { "qwen3.7-plus": profile(1_000_000, 8192, "thinking-preserved", "https://www.alibabacloud.com/help/en/model-studio/text-generation-model/", "application-budget") },
  doubao: {
    "doubao-seed-2-1-pro-260915": profile(1_024_000, 256_000, "thinking-encrypted", "https://www.volcengine.com/docs/ark/model-list"),
    "doubao-seed-2-1-lite-260915": profile(1_024_000, 256_000, "thinking-encrypted", "https://www.volcengine.com/docs/ark/model-list")
  }
};

export function resolveModelProfile(provider: ModelProvider, model: string): ModelProfile | undefined {
  const value = Object.prototype.hasOwnProperty.call(profiles[provider], model) ? profiles[provider][model] : undefined;
  return value ? { ...value } : undefined;
}

// "supported" means an adapter/profile exists, not that this account or endpoint passed a live probe.
export const providerOptions: ProviderOption[] = [
  { id: "deepseek", label: "DeepSeek", baseURL: "https://api.deepseek.com", models: [
    { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", supported: true },
    { id: "deepseek-flash", label: "DeepSeek V4.1 Flash", supported: true }
  ], privacy: "任务上下文会发送给 DeepSeek；数据保留以服务条款和账户协议为准。" },
  { id: "openai", label: "OpenAI", baseURL: "https://api.openai.com/v1", models: [
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", supported: true },
    { id: "gpt-5.6-terra", label: "GPT-5.6 Terra", supported: true },
    { id: "gpt-6-astra", label: "GPT-6 Astra", supported: true }
  ], privacy: "API 数据默认不用于训练。响应使用 store=false；这不代表零保留，安全日志、缓存和账户协议仍可能保留数据。" },
  { id: "qwen", label: "通义千问", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", models: [
    { id: "qwen3.7-plus", label: "Qwen3.7 Plus", supported: true }
  ], privacy: "任务上下文及续接思考内容发送给所选阿里云地域；保留政策以账户、地域及服务协议为准。" },
  { id: "doubao", label: "豆包", baseURL: "https://ark.cn-beijing.volces.com/api/v3", models: [
    { id: "doubao-seed-2-1-pro-260915", label: "Doubao Seed 2.1 Pro", supported: true },
    { id: "doubao-seed-2-1-lite-260915", label: "Doubao Seed 2.1 Lite", supported: true }
  ], privacy: "任务上下文发送给火山方舟；数据保留以所选地域和账户协议为准。加密思考状态仅用于本次任务续接。" },
  { id: "anthropic", label: "Anthropic", baseURL: "https://api.anthropic.com/v1", models: [
    { id: "claude-sonnet-5", label: "Claude Sonnet 5", supported: true }
  ], privacy: "API 默认不用于训练；标准保留、零保留协议及特定模型例外不同，以账户协议为准。思考签名只用于本次任务续接。" }
];
