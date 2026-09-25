import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ErrorToast } from "../src/renderer/src/ErrorToast";
import { cruiseErrorMessage } from "../src/renderer/src/cruise/cruiseError";

describe("cruise error feedback", () => {
  it("turns the known Electron error into a short actionable message", () => {
    const cause = new Error("Error invoking remote method 'cruise:update-settings': Error: 请先在“模型与隐私”中验证并保存模型配置。");
    expect(cruiseErrorMessage(cause, "fallback")).toBe("请先在“模型与隐私”中点击“检测并保存”，显示“已就绪”后再开启后台阅读。");
  });
  it("does not display unknown remote errors or arbitrary content", () => {
    expect(cruiseErrorMessage(new Error("Error invoking remote method 'cruise:update-settings': Error: private-path-and-key"), "无法开启后台阅读。")).toBe("无法开启后台阅读。");
    expect(cruiseErrorMessage("untrusted", "fallback")).toBe("fallback");
  });
  it("provides an explicit accessible close control for transient and persistent errors", () => {
    for (const transient of [false, true]) {
      const html = renderToStaticMarkup(createElement(ErrorToast, { message: "请检查配置", transient, onDismiss() {} }));
      expect(html).toContain('role="alert"');
      expect(html).toContain('aria-label="关闭提示"');
      expect(html).toContain("请检查配置");
    }
  });
});
