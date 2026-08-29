import { describe, expect, it } from "vitest";
import { resolveStuckSessionId } from "../src/renderer/src/stuck/StuckPanel";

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
