import { describe, expect, it, vi } from "vitest";
import { DeveloperLog } from "../src/main/developerLog";

describe("DeveloperLog", () => {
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
