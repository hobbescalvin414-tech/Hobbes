import { describe, expect, it } from "vitest";
import { presentStuckError, resolveStuckSessionId } from "../src/renderer/src/stuck/presentation";

describe("StuckPanel session cleanup", () => {
  it("falls back to the preallocated session while the start response is pending", () => {
    expect(resolveStuckSessionId(null, null, "pending-session")).toBe("pending-session");
  });

  it("prefers the session attached to the displayed result", () => {
    expect(resolveStuckSessionId(
      { sessionId: "draft-session" },
      { sessionId: "question-session" },
      "pending-session"
    )).toBe("draft-session");
  });
});

describe("StuckPanel error presentation", () => {
  it("hides Electron IPC internals for protocol failures", () => {
    expect(presentStuckError(
      new Error("Error invoking remote method 'stuck:reply': AgentError: Task reached its step limit"),
      "fallback"
    )).toBe("模型没有按预期完成整理，请重试。");
  });

  it("uses a safe contextual fallback for unknown failures", () => {
    expect(presentStuckError(new Error("private implementation detail"), "无法生成文边标注，请重试。"))
      .toBe("无法生成文边标注，请重试。");
  });

  it.each([
    "Model provider response did not start in time",
    "Model provider stream became idle"
  ])("presents %s as the same safe timeout message", (message) => {
    expect(presentStuckError(new Error(message), "fallback")).toBe("模型响应超时，请重试。");
  });
});
