import type { StuckDraft, StuckQuestion } from "../../../shared/stuck";

export function resolveStuckSessionId(
  draft: Pick<StuckDraft, "sessionId"> | null,
  question: Pick<StuckQuestion, "sessionId"> | null,
  pending: string | null
): string | null {
  return draft?.sessionId ?? question?.sessionId ?? pending;
}

export function presentStuckError(cause: unknown, fallback: string): string {
  const message = cause instanceof Error ? cause.message : "";
  if (/payment required|insufficient balance|Model provider rejected the request \(402\)/i.test(message)) {
    return "模型服务余额不足或计费不可用，请检查模型账户并充值或恢复计费后再试。正文仍可正常编辑和保存。";
  }
  if (/恢复内容|recovery/i.test(message)) return "正文有待处理的恢复内容，请处理后再开始交流。";
  if (/故事信息/.test(message)) return "请先保存故事信息，或明确放弃修改。";
  if (/项目已切换/.test(message)) return "项目已切换，请重新打开操作。";
  if (/Interactive work is already active/i.test(message)) return "Hobbes 还在和你交流，请先完成或结束当前交流。";
  if (/cancelled|canceled/i.test(message)) return "任务已取消。";
  if (/deadline|timed? out|timeout|did not start in time|stream became idle/i.test(message)) return "模型响应超时，请重试。";
  if (/rate.?limit|too many requests/i.test(message)) return "模型服务繁忙，请稍后重试。";
  if (/api key|authentication|unauthorized|forbidden/i.test(message)) return "模型配置不可用，请检查 API Key。";
  if (/config (?:not found|has invalid fields|permissions are too broad)|could not load the local model configuration/i.test(message)) {
    return "模型配置不可用，请检查本机配置文件。";
  }
  if (/document changed|revision conflict/i.test(message)) return "正文已发生变化，请重新选择文本后再试。";
  if (/step limit|tool call limit|valid task result|task schema|bounded exploration|invalid tool input/i.test(message)) {
    return "模型没有按预期完成整理，请重试。";
  }
  if (/could not reach|network|temporarily failed/i.test(message)) return "暂时无法连接模型服务，请稍后重试。";
  return fallback;
}
