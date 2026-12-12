const messages = new Map([
  ["请先在“模型与隐私”中验证并保存模型配置。", "请先到“模型与隐私”点击“检测并保存”。"],
  ["模型设置已改变，请刷新页面后重试。", "模型已更改，请重新开启巡航。"],
  ["模型设置已改变，请重新确认巡航的数据与费用说明。", "模型已更改，请重新确认发送范围和费用。"],
  ["请重新打开巡航说明，确认当前模型与费用。", "请重新确认模型和费用。"],
  ["模型设置读取失败，请先恢复系统密钥存储后重新打开应用。", "请在“模型与隐私”中检查密钥存储。"]
]);

export function cruiseErrorMessage(cause: unknown, fallback: string): string {
  if (!(cause instanceof Error)) return fallback;
  // Only application-authored messages are displayed; never expose arbitrary IPC errors.
  const message = cause.message.replace(/^Error invoking remote method 'cruise:update-settings':\s*/, "").replace(/^Error:\s*/, "");
  return messages.get(message) ?? fallback;
}
