import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logActivity } from "../src/main/logActivity";
import { traceDetails } from "../src/runtime/traceDetails";
import { describe, expect, it, vi } from "vitest";
import { DeveloperLog } from "../src/main/developerLog";

describe("DeveloperLog", () => {
  it("includes model metrics in developer snapshots and live updates", () => {
    const log = new DeveloperLog();
    const listener = vi.fn();
    log.subscribe(listener);
    const event = {
      invocationId: "run", sequence: 2, projectId: "project", taskId: "reader", taskVersion: "1",
      occurredAt: "2026-09-04T12:00:00.000Z", totalTokens: 123, reasoningTokens: 10, cacheReadTokens: 50
    };
    log.publish({ ...event, eventType: "provider/completed" });
    log.publish({ ...event, eventType: "invocation/completed", status: "succeeded" });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([log.snapshot(), listener.mock.calls])).toContain("cacheReadTokens");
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

it("persists project-scoped diagnostics, pages, filters and forgets deleted projects", async () => {
  const dir = mkdtempSync(join(tmpdir(),"hobbes-work-log-"));
  const file = join(dir,"log.sqlite");
  let log = new DeveloperLog(file,false);
  try {
    for (let i=0;i<104;i++) log.activity("a","edit",String(i),{i});
    log.activity("b","edit","other",{});
    log.operation.run("interaction",()=>{
      logActivity(log,"a","document:record-writing",{edits:[{before:"private",after:"draft",source:"paste",at:0}]},true,false,4);
      log.publish({invocationId:"run",sequence:1,projectId:"a",taskId:"review",taskVersion:"1",
        eventType:"provider/requested",occurredAt:new Date().toISOString(),
        diagnostics:traceDetails("provider/requested",{messages:[{id:"msg",role:"user",content:[{type:"text",text:"private"}]}],
          primaryTerminal:{name:"finish"},tools:[],maxOutputTokens:100})});
      logActivity(log,"a","review:start",{focus:"private"},new Error("sk-private"),true,10);
    });
    log.close();
    log = new DeveloperLog(file,false);
    const first = await log.page("a",{});
    expect(first.persistent).toBe(true);
    expect(first.events).toHaveLength(100);
    expect((await log.page("a",{before:first.next})).events.map(e=>e.summary)).toEqual(["6","5","4","3","2","1","0"]);
    expect((await log.page("a",{issues:true})).events).toHaveLength(1);
    expect((await log.page("a",{search:"interaction"})).events).toHaveLength(3);
    expect((await log.page("a",{invocationId:"run"})).events[0].detail).toMatchObject({diagnostics:{messages:[{chars:7}]}});
    expect(JSON.stringify(first)).not.toMatch(/private|draft/);
    log.remove("a");
    log.activity("a","late","late",{});
    expect((await log.page("a",{})).events).toEqual([]);
    expect((await log.page("b",{})).events).toHaveLength(1);
  } finally {
    log.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

it("rejects accidental prose in positions and isolates fallback events even with reused run IDs",async()=>{
  const detail = traceDetails("assistant/completed",{role:"assistant",id:"m",content:[
    {type:"tool_call",rawInput:"private",parsedInput:{paragraph:"私稿",from:"private",to:4}}
  ]});
  expect(JSON.stringify(detail)).not.toMatch(/private|私稿/);
  expect(detail).toMatchObject({calls:[{to:4}]});
  const log = new DeveloperLog(undefined,false);
  for(const projectId of ["a","b"]) log.publish({projectId,invocationId:"same",taskId:"review",taskVersion:"1",
    sequence:1,eventType:"invocation/started",occurredAt:new Date().toISOString()});
  expect((await log.page("a",{})).events.map(e=>e.projectId)).toEqual(["a"]);
});
