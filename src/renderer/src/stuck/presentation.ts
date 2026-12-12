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
    return "请检查模型账户余额和账单。";
  }
  if (/恢复内容|recovery/i.test(message)) return "请先处理正文恢复。";
  if (/故事信息/.test(message)) return "请先保存或放弃故事信息的修改。";
  if (/项目已切换/.test(message)) return "项目已切换，请重试。";
  if (/Interactive work is already active/i.test(message)) return "请先结束当前任务。";
  if (/cancelled|canceled/i.test(message)) return "任务已取消。";
  if (/deadline|timed? out|timeout|did not start in time|stream became idle/i.test(message)) return "模型响应超时，请重试。";
  if (/rate.?limit|too many requests/i.test(message)) return "模型服务繁忙，请稍后重试。";
  if (/api key|authentication|unauthorized|forbidden/i.test(message)) return "模型配置不可用，请检查 API Key。";
  if (/config (?:not found|has invalid fields|permissions are too broad)|could not load the local model configuration/i.test(message)) {
    return "模型配置不可用，请检查本机配置文件。";
  }
  if (/document changed|revision conflict/i.test(message)) return "正文已变动，请重新选取。";
  if (/step limit|tool call limit|valid task result|task schema|bounded exploration|invalid tool input/i.test(message)) {
    return "整理未完成，请重试。";
  }
  if (/could not reach|network|temporarily failed/i.test(message)) return "暂时无法连接模型服务，请稍后重试。";
  return fallback;
}
