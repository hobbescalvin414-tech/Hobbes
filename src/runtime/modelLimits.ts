type ModelLimits = {
  contextWindow: number;
  defaultOutputTokens: number;
  maxOutputTokens: number;
};

// DeepSeek GET /models returns id/object/owned_by, not context or output limits.
// Verified 2026-09-23: https://api-docs.deepseek.com/quick_start/pricing
// Keep the requested output budget separate from the model's maximum output.
const deepSeekModels: Readonly<Record<string, ModelLimits>> = {
  "deepseek-v4-pro": { contextWindow: 1_000_000, defaultOutputTokens: 64_000, maxOutputTokens: 384_000 },
  "deepseek-flash": { contextWindow: 1_000_000, defaultOutputTokens: 64_000, maxOutputTokens: 384_000 },
  "deepseek-v4-flash": { contextWindow: 1_000_000, defaultOutputTokens: 64_000, maxOutputTokens: 384_000 },
  // Compatibility profiles for older deployments; explicit configuration wins.
  "deepseek-chat": { contextWindow: 128_000, defaultOutputTokens: 64_000, maxOutputTokens: 64_000 },
  "deepseek-reasoner": { contextWindow: 128_000, defaultOutputTokens: 64_000, maxOutputTokens: 64_000 }
};

export function resolveDeepSeekLimits(model: string, contextWindow?: number, maxOutputTokens?: number): {
  contextWindow: number;
  maxOutputTokens: number;
} {
  const profile = deepSeekModels[model];
  const window = contextWindow ?? profile?.contextWindow;
  const output = maxOutputTokens ?? profile?.defaultOutputTokens;
  if (window === undefined || output === undefined) {
    throw new Error("未知模型需要显式配置 contextWindow 和 maxOutputTokens；模型列表接口不提供容量。");
  }
  if (!Number.isInteger(window) || window <= 0 || !Number.isInteger(output) || output <= 0 || output >= window) {
    throw new Error("maxOutputTokens 必须为正整数且小于 contextWindow。");
  }
  if (profile && output > profile.maxOutputTokens) {
    throw new Error("maxOutputTokens 超出该模型已知的输出上限。");
  }
  return { contextWindow: window, maxOutputTokens: output };
}
