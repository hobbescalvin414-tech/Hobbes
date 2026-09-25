import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentRuntime } from "../runtime/runtime";
import { defineSchema } from "../runtime/schema";
import { createCostAccumulator, createUsageAccumulator } from "../runtime/usage";
import type { CanonicalRequest, ProviderAdapter, ToolDefinition } from "../runtime/types";
import type { ModelTestResult } from "../shared/modelSettings";

/** This module deliberately has no project store, context contributors, or diagnostic sinks. */
export async function probeModel(provider: ProviderAdapter, signal: AbortSignal): Promise<ModelTestResult> {
  try { return await runProbe(provider, signal); }
  catch {
    return { ok: false, checkedAt: new Date().toISOString(), checks: [], message: modelFailureMessage(signal.aborted ? "cancelled" : "provider") };
  }
}

async function runProbe(provider: ProviderAdapter, signal: AbortSignal): Promise<ModelTestResult> {
  const checkedAt = new Date().toISOString();
  const first = randomUUID();
  const second = randomUUID();
  const checks: string[] = [];
  let toolUsageMissing = false;
  const limit = Math.min(8192, provider.capabilities(provider.model).maxOutputTokens);
  const boundedProvider: ProviderAdapter = {
    id: provider.id, model: provider.model,
    capabilities: (model) => ({ ...provider.capabilities(model), maxOutputTokens: limit }),
    async *stream(request, context) {
      let usageValid = false;
      for await (const event of provider.stream({ ...request, maxOutputTokens: Math.min(limit, request.maxOutputTokens) }, context)) {
        if (event.type === "usage") {
          const { inputTokens, outputTokens } = event.usage;
          usageValid ||= Number.isSafeInteger(inputTokens) && inputTokens > 0 && Number.isSafeInteger(outputTokens) && outputTokens > 0;
        }
        if (event.type === "response-end" && !usageValid) {
          toolUsageMissing = true;
          throw new Error("usage-unavailable");
        }
        yield event;
      }
    },
    countTokens: (request) => provider.countTokens({ ...request, maxOutputTokens: Math.min(limit, request.maxOutputTokens) }),
    invalidateTokenCount: (id) => provider.invalidateTokenCount?.(id)
  };
  const request: CanonicalRequest = {
    invocationId: randomUUID(), requestId: randomUUID(), model: provider.model,
    messages: [{ id: randomUUID(), role: "user", content: [{ type: "text", text: "这是不含任何用户内容的连接测试。请只回答：连接正常。不要调用工具。" }] }],
    tools: [], primaryTerminal: { name: "finish_connection_test", description: "连接测试终结", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
    toolChoice: "auto", maxOutputTokens: limit
  };
  let ended = false;
  let text = false;
  let hasUsage = false;
  let unexpectedTool = false;
  try {
    for await (const event of provider.stream(request, {
      invocationId: request.invocationId, requestId: request.requestId, attempt: 1, signal,
      resolvedCapabilities: provider.capabilities(provider.model), usage: createUsageAccumulator(), cost: createCostAccumulator()
    })) {
      if (signal.aborted) throw new Error("cancelled");
      if (event.type === "transport-error") throw new Error(event.error.code);
      if (event.type === "text-delta" && event.text.trim()) text = true;
      if (event.type === "tool-call-start" || (event.type === "block-start" && event.block === "tool-call")) unexpectedTool = true;
      if (event.type === "usage") {
        const { inputTokens, outputTokens } = event.usage;
        hasUsage ||= Number.isSafeInteger(inputTokens) && inputTokens > 0 && Number.isSafeInteger(outputTokens) && outputTokens > 0;
      }
      if (event.type === "response-end" && event.finishReason === "stop") ended = true;
    }
    if (!ended || !text || unexpectedTool) throw new Error("provider-contract");
    checks.push("鉴权与文本流");
    if (!hasUsage) throw new Error("usage-unavailable");
    checks.push("用量报告");
    let firstRead = false;
    let secondRead = false;
    const empty = defineSchema("1", z.object({}).strict());
    const token = defineSchema("1", z.object({ value: z.string().min(1).max(100) }).strict());
    const tools: ToolDefinition<unknown, unknown>[] = [{
      name: "read_test_value", version: "1", description: "第一步：读取合成测试值。", input: empty, output: token,
      access: [], effect: "none", authority: "observe", approval: "never", parallelSafety: "sequential",
      idempotency: "idempotent", repeatability: "repeatable",
      async run() { firstRead = true; return { value: first }; }
    }, {
      name: "check_test_value", version: "1", description: "第二步：传入第一步读取的完整值，获取最终测试值。", input: token, output: token,
      access: [], effect: "none", authority: "observe", approval: "never", parallelSafety: "sequential",
      idempotency: "idempotent", repeatability: "repeatable",
      async run(input) {
        const value = token.parse(input);
        if (!firstRead || value.value !== first) throw new Error("Invalid synthetic value");
        secondRead = true; return { value: second };
      }
    }];
    const runtime = new AgentRuntime({
      provider: boundedProvider, tools,
      executionJournal: { async append() {}, async read() { return []; } }
    });
    const handle = runtime.start({
      id: "model-connection-probe", version: "1", input: empty,
      objective: "依次调用 read_test_value、check_test_value，然后仅调用 finish_model_test，将第二个工具返回的 value 原样作为结果。所有内容均为随机合成值。",
      instructions: [], context: { contributors: [], availableSources: [] },
      tools: tools.map((tool) => ({ toolName: tool.name, access: [], allowedEffects: ["none"] })),
      primaryTerminal: { name: "finish_model_test", description: "仅返回第二个工具的完整 value。", input: token },
      providerRequirements: ["native-tools", "streaming-tool-arguments"], activityMappingKey: "model-test",
      turns: { maxToolTurns: 2, maxTerminalAttempts: 2, proseResponse: "finalize" }
    }, {}, { projectId: "synthetic-model-test", currentDocumentId: "synthetic", currentDocumentRevision: 1 });
    const cancel = (): void => handle.cancel("Model test cancelled");
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      const result = await handle.result;
      if (!firstRead || !secondRead || result.value.value !== second) throw new Error("provider-contract");
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    checks.push("普通工具调用", "工具结果续轮与推理状态", "独立终结动作");
    if (signal.aborted) throw new Error("cancelled");
    return { ok: true, checkedAt, checks, message: "连接与工具能力检测通过。探针未读取任何项目内容。" };
  } catch (error) {
    const code = signal.aborted ? "cancelled" : toolUsageMissing ? "usage-unavailable" : error instanceof Error && "code" in error ? String(error.code) : error instanceof Error ? error.message : "provider";
    return { ok: false, checkedAt, checks, message: modelFailureMessage(code) };
  } finally {
    provider.invalidateTokenCount?.(request.invocationId);
  }
}

export function modelFailureMessage(code: string): string {
  if (code === "cancelled") return "检测已取消。";
  if (code === "authentication") return "密钥无效或没有模型访问权限，请检查密钥与服务区域。";
  if (code === "billing") return "模型账户余额或额度不足，请检查 Provider 计费设置。";
  if (code === "rate-limit") return "模型服务限流，请稍后手动重试。";
  if (code === "deadline" || code === "response-start" || code === "stream-idle") return "模型响应超时，请检查网络后重试。";
  if (code === "provider-network") return "无法连接模型服务，请检查网络和官方服务地址。";
  if (code === "usage-unavailable") return "模型未返回所需用量信息，暂不能通过能力检测。";
  if (code === "provider-contract" || code === "capability") return "模型未完成所需的工具调用流程，此配置暂不可用于 Hobbes 任务。";
  return "模型检测失败，请检查模型名称、访问权限和服务状态。";
}
