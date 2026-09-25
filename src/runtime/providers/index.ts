import type { ProviderAdapter } from "../types";
import { DeepSeekChatAdapter } from "../deepSeekProvider";
import { type ModelConnection } from "./base";
import { OpenAIResponsesAdapter } from "./openai";
import { AnthropicMessagesAdapter } from "./anthropic";
import { RegionalChatAdapter } from "./chat";
import { resolveModelProfile } from "./profiles";

export { providerOptions, resolveModelProfile, type ModelProfile } from "./profiles";
export type { ModelConnection } from "./base";

export function createModelProvider(config: ModelConnection, fetcher: typeof fetch = fetch): ProviderAdapter {
  if (!resolveModelProfile(config.provider, config.model)) throw new Error("该模型尚无已维护的能力配置。");
  if (config.provider === "deepseek") return new DeepSeekChatAdapter(config, fetcher);
  if (config.provider === "openai") return new OpenAIResponsesAdapter(config, fetcher);
  if (config.provider === "anthropic") return new AnthropicMessagesAdapter(config, fetcher);
  return new RegionalChatAdapter(config, fetcher);
}
