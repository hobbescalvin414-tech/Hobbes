import { describe, expect, it, vi } from "vitest";
import { DeveloperLog } from "../src/main/developerLog";

describe("DeveloperLog", () => {
  it("keeps model metrics out of developer snapshots and live updates", () => {
    const log = new DeveloperLog();
    const listener = vi.fn();
    log.subscribe(listener);
    const event = {
      invocationId: "run", sequence: 2, projectId: "project", taskId: "reader", taskVersion: "1",
      occurredAt: "2026-09-04T12:00:00.000Z", totalTokens: 123, reasoningTokens: 10, cacheReadTokens: 50
    };
    log.publish({ ...event, eventType: "provider/completed" });
    log.publish({ ...event, eventType: "invocation/completed", status: "succeeded" });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([log.snapshot(), listener.mock.calls])).not.toContain("Tokens");
  });

  it("combines runtime, scheduler, and reasoning events by invocation without exposing other projects", () => {
    const log = new DeveloperLog();
    const listener = vi.fn();
    log.subscribe(listener);

    log.publish({
      invocationId: "invocation-a",
      sequence: 1,
      projectId: "project-a",
      taskId: "cruise-memory-maintenance",
      taskVersion: "1",
      eventType: "invocation/started",
      occurredAt: "2026-09-04T12:00:00.000Z"
    });
    log.recordReasoning({
      occurredAt: "2026-09-04T12:00:01.000Z",
      provider: "deepseek",
      model: "deepseek-reasoner",
      invocationId: "invocation-a",
      requestId: "request-a",
      attempt: 1,
      status: "completed",
      finishReason: "stop",
      chunks: 3,
      reasoningContent: "private reasoning"
    });
    log.recordCruise({
      occurredAt: "2026-09-04T12:00:02.000Z",
      projectId: "project-b",
      type: "scheduler.waiting",
      summary: "waiting"
    });

    const snapshot = log.snapshot("project-a");
    expect(snapshot.events.map((event) => event.source)).toEqual(["runtime", "reasoning"]);
    expect(snapshot.events[1].detail).toMatchObject({ reasoningContent: "private reasoning" });
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
