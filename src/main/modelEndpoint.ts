import type { ModelProvider } from "../shared/modelSettings";
import { assertModelUrl } from "./modelFetch";

export function modelEndpoint(provider: ModelProvider, value: string): string {
  const url = assertModelUrl(value);
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${provider === "anthropic" && url.hostname === "api.anthropic.com" && !path ? "/v1" : path}`;
}

export function isOfficialModelEndpoint(provider: ModelProvider, value: string): boolean {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  const path = url.pathname.replace(/\/+$/, "");
  if (url.protocol !== "https:" || url.port) return false;
  return provider === "deepseek"
    ? host === "api.deepseek.com" && ["", "/v1"].includes(path)
    : provider === "openai"
      ? host === "api.openai.com" && path === "/v1"
      : provider === "anthropic"
        ? host === "api.anthropic.com" && ["", "/v1"].includes(path)
        : provider === "qwen"
          ? (["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "dashscope-us.aliyuncs.com"].includes(host)
            || /^[a-z0-9-]+\.(cn-beijing|ap-southeast-1|us-east-1)\.maas\.aliyuncs\.com$/.test(host)) && path === "/compatible-mode/v1"
          : /^ark\.(cn-beijing|cn-shanghai)\.volces\.com$/.test(host) && path === "/api/v3";
}
