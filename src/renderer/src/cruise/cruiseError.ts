const messages = new Map([
  ["请先在“模型与隐私”中验证并保存模型配置。", "请先在“模型与隐私”中点击“检测并保存”，显示“已就绪”后再开启后台阅读。"],
  ["模型设置已改变，请刷新页面后重试。", "模型配置已更新，请重新打开后台阅读设置并确认。"],
  ["模型设置已改变，请重新确认巡航的数据与费用说明。", "模型配置已更新，请重新确认后台阅读的数据与费用说明。"],
  ["请重新打开巡航说明，确认当前模型与费用。", "请重新打开后台阅读说明，确认当前模型与费用。"],
  ["模型设置读取失败，请先恢复系统密钥存储后重新打开应用。", "模型设置暂不可用，请检查“模型与隐私”中的安全存储状态。"]
]);

export function cruiseErrorMessage(cause: unknown, fallback: string): string {
  if (!(cause instanceof Error)) return fallback;
  // Only application-authored messages are displayed; never expose arbitrary IPC errors.
  const message = cause.message.replace(/^Error invoking remote method 'cruise:update-settings':\s*/, "").replace(/^Error:\s*/, "");
  return messages.get(message) ?? fallback;
}
