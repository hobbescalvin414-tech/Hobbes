import { contextOperations, contextTool } from "./contextTool";
import type { ContextWorkspace } from "./contextWorkspace";
import type { AppendEvent } from "./journal";
import { RuntimeError } from "./runtimeError";
import type { CanonicalMessage, CanonicalRequest, ProviderAdapter, ToolCallBlock, ToolResultMessage } from "./types";

type Assistant = Extract<CanonicalMessage, { role: "assistant" }>;

export async function organizeContext(
  workspace: ContextWorkspace, request: CanonicalRequest, oldLength: number, eligible: string[],
  provider: ProviderAdapter, capacity: number, nextId: () => string, signal: AbortSignal, append: AppendEvent,
  read: (request: CanonicalRequest, tokens: number) => Promise<Assistant>
): Promise<readonly CanonicalMessage[]> {
  const { messages } = request;
  if (!eligible.length) return messages;
  const { inputTokens } = await provider.countTokens(request);
  if (inputTokens <= capacity / 2) return messages;

  // Reuse the working prefix. Unseen results enter neither the planning request nor its editable history.
  const prefix = messages.slice(0, oldLength);
  const urgent = inputTokens >= Math.floor(capacity * 0.9);
  const instruction = [
    "现在只整理本次任务的已读材料。单独调用一次 manage_context，禁止展开、执行其他工具或提交任务。",
    urgent ? "容量已达九成。集中折叠旧材料，尽量降至一半以下，保留关键判断、来源和待核对的问题。" :
      "按主题折叠暂时不用的材料，保留下一步要精读的原文。只提交需要调整的部分。",
    "自行选择折叠并摘要（fold）或删除并摘要（discard）。只对确定不再需要原文的冗余材料用后者，关键证据和存疑材料保留回读能力。",
    "当前可整理的原文编号为 " + eligible.join("、") + "。"
  ].join("");
  const planRequest: CanonicalRequest = {
    ...request, requestId: nextId(), toolChoice: { specific: contextTool.name },
    maxOutputTokens: Math.min(4096, request.maxOutputTokens),
    messages: [...prefix, { id: nextId(), role: "user", content: [{ type: "text", text: instruction }] }]
  };
  const requestId = planRequest.requestId;
  try {
    const measured = await provider.countTokens(planRequest);
    if (measured.inputTokens > capacity + request.maxOutputTokens - planRequest.maxOutputTokens) return messages;
    await append("context/folding-requested", { requestId, urgent, inputTokens });
    const response = await read(planRequest, measured.inputTokens);
    signal.throwIfAborted();
    const calls = response.content.filter(block => block.type === "tool_call");
    if (calls.length !== 1) throw new Error("整理时只接受一次工具调用。");
    const operations = contextOperations(calls[0]);
    const plan = workspace.plan(prefix, operations);
    const candidate = plan.render([...plan.messages, ...messages.slice(oldLength)]);
    // Compare like-for-like: a provider may have replaced its usage anchor with the planning request.
    provider.invalidateTokenCount?.(request.invocationId);
    const baseline = await provider.countTokens(request);
    const after = await provider.countTokens({ ...request, messages: candidate });
    if (after.inputTokens >= baseline.inputTokens) throw new Error("整理未减少输入。");
    signal.throwIfAborted();
    await append("context/folding-completed", { requestId, inputTokens, remainingTokens: after.inputTokens, operations });
    plan.commit();
    return candidate;
  } catch (cause) {
    signal.throwIfAborted();
    if (cause instanceof RuntimeError && cause.code === "cancelled") throw cause;
    await append("context/folding-failed", { requestId, code: cause instanceof RuntimeError ? cause.code : "invalid-plan" });
    return messages;
  } finally {
    provider.invalidateTokenCount?.(request.invocationId);
  }
}

export async function manageContext(
  workspace: ContextWorkspace, request: CanonicalRequest, response: Assistant, call: ToolCallBlock,
  provider: ProviderAdapter, capacity: number, resultId: string, signal: AbortSignal
): Promise<{ history: readonly CanonicalMessage[]; result: ToolResultMessage }> {
  const operations = contextOperations(call);
  const plan = workspace.plan(request.messages, operations, resultId);
  const result: ToolResultMessage = {
    id: resultId, role: "tool", toolName: contextTool.name, callId: call.callId!, status: "ok",
    content: [{ type: "json", value: { operations: plan.output } }]
  };
  const estimate = await provider.countTokens({ ...request, messages: [...plan.messages, response, result] });
  signal.throwIfAborted();
  if (estimate.inputTokens > capacity) throw new Error("本批结果超出容量，请先收起其他材料或分批展开。");
  plan.commit();
  return { history: plan.messages, result };
}
