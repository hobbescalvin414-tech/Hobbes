import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AgentRuntime,
  FakeProvider,
  MemoryExecutionJournal,
  MemoryContentReferenceStore,
  defineSchema,
  toolCallEvents,
  type RuntimeAuditEvent,
  type RuntimeTraceEvent,
  type ContextContributor,
  type TaskProfile,
  type ToolDefinition
} from "../src/runtime";

const input = defineSchema("1", z.object({ secret: z.string() }).strict());
const result = defineSchema("1", z.object({ answer: z.string() }).strict());
const task: TaskProfile<{ secret: string }, { answer: string }> = {
  id: "audit-test",
  version: "1",
  input,
  objective: "Return a bounded answer.",
  instructions: [],
  context: { contributors: [], availableSources: [] },
  tools: [],
  primaryTerminal: { name: "finish_audit_test", description: "finish", input: result },
  providerRequirements: ["native-tools"],
  activityMappingKey: "audit-test",
  turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
};
const project = { projectId: "project", currentDocumentId: "document", currentDocumentRevision: 1 };

describe("runtime observability", () => {
  it("keeps evidence and stream state local to concurrent invocations on one runtime", async () => {
    const journal = new MemoryExecutionJournal();
    const store = new MemoryContentReferenceStore();
    const finish = toolCallEvents("same-call-id", task.primaryTerminal.name, { answer: "done" });
    const runtime = new AgentRuntime({
      provider: new FakeProvider([finish, finish]),
      executionJournal: journal,
      contentReferenceStore: store,
      tools: [],
      contextContributors: [{
        id: "focus", version: "1",
        async contribute(_, { projectId }) {
          return [{ kind: "focus", authority: "manuscript", content: projectId }];
        }
      }]
    });
    const profile = { ...task, context: { contributors: ["focus"], availableSources: [] } };
    const projects = ["first-manuscript", "second-manuscript"];
    const runs = projects.map((projectId) => runtime.start(profile, { secret: "" }, { ...project, projectId }));
    const outcomes = await Promise.all(runs.map((run) => run.result));

    for (const [index, { diagnostics }] of outcomes.entries()) {
      const { invocationId } = runs[index];
      expect(diagnostics.usage.providerRequests).toBe(1);
      expect(diagnostics.internalEvidence).toHaveLength(1);
      const [evidence] = diagnostics.internalEvidence;
      expect(evidence.invocationId).toBe(invocationId);
      expect(evidence.contentRef.invocationId).toBe(invocationId);
      const bytes = await store.readContent(evidence.contentRef);
      expect(new TextDecoder().decode(bytes!)).toContain(projects[index]);
      const events = await journal.read(invocationId);
      expect(events.filter(({ type }) => type === "evidence/issued")).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain(projects[1 - index]);
    }
  });

  it("preserves Memory authority without treating staged or write results as manuscript evidence", async () => {
    const empty = defineSchema("1", z.object({}).strict());
    const memoryOutput = defineSchema("1", z.object({
      authority: z.enum(["project-memory", "ai-inference"]),
      value: z.string()
    }).strict());
    const memoryRead: ToolDefinition<Record<string, never>, { authority: "project-memory" | "ai-inference"; value: string }> = {
      name: "read_memory_file",
      version: "1",
      description: "read memory",
      input: empty,
      output: memoryOutput,
      access: ["project-memory:read"],
      effect: "none",
      authority: "observe",
      approval: "never",
      parallelSafety: "parallel-safe",
      idempotency: "idempotent",
      repeatability: "repeatable",
      evidenceAuthority: (output) => output.authority,
      async run() { return { authority: "ai-inference", value: "private staged draft" }; }
    };
    const memoryWrite: ToolDefinition<Record<string, never>, { value: string }> = {
      ...memoryRead,
      name: "write_memory_file",
      output: defineSchema("1", z.object({ value: z.string() }).strict()),
      access: ["project-memory:write"],
      effect: "local-transient",
      authority: "suggest",
      parallelSafety: "sequential",
      evidenceAuthority: () => "ai-inference",
      async run() { return { value: "staged" }; }
    };
    const provider = new FakeProvider([
      toolCallEvents("read", "read_memory_file", {}),
      toolCallEvents("write", "write_memory_file", {}),
      toolCallEvents("terminal", "finish_audit_test", { answer: "done" })
    ]);
    const runtime = new AgentRuntime({
      provider,
      tools: [memoryRead, memoryWrite] as ToolDefinition<unknown, unknown>[],
      executionJournal: new MemoryExecutionJournal()
    });
    const memoryTask: TaskProfile<{ secret: string }, { answer: string }> = {
      ...task,
      tools: [
        { toolName: "read_memory_file", access: ["project-memory:read"], allowedEffects: ["none"] },
        { toolName: "write_memory_file", access: ["project-memory:write"], allowedEffects: ["local-transient"] }
      ]
    };

    const outcome = await runtime.start(memoryTask, { secret: "input" }, project).result;
    const toolEvidence = outcome.diagnostics.internalEvidence.filter((item) => item.source.kind.startsWith("tool:"));

    expect(toolEvidence.map((item) => [item.source.kind, item.authority])).toEqual([
      ["tool:read_memory_file", "ai-inference"],
      ["tool:write_memory_file", "ai-inference"]
    ]);
  });

  it("issues Runtime-owned evidence for model-visible context and tool results", async () => {
    const contentStore = new MemoryContentReferenceStore();
    const audit: RuntimeAuditEvent[] = [];
    const empty = defineSchema("1", z.object({}).strict());
    const toolOutput = defineSchema("1", z.object({
      excerpt: z.string(),
      sourceVersions: z.array(z.object({ source: z.string(), id: z.string(), revision: z.number().int() }))
    }).strict());
    const contributor: ContextContributor = {
      id: "focus",
      version: "1",
      async contribute() {
        return [{
          kind: "focus-manuscript",
          content: { text: "private focus" },
          authority: "manuscript",
          sourceVersions: [{ source: "manuscript", id: "document", revision: 1 }]
        }];
      }
    };
    const tool: ToolDefinition<Record<string, never>, { excerpt: string; sourceVersions: { source: string; id: string; revision: number }[] }> = {
      name: "read_context",
      version: "1",
      description: "Read context",
      input: empty,
      output: toolOutput,
      access: ["manuscript:read"],
      effect: "none",
      authority: "observe",
      approval: "never",
      parallelSafety: "parallel-safe",
      idempotency: "idempotent",
      repeatability: "repeatable",
      evidenceAuthority: () => "manuscript",
      async run() {
        return { excerpt: "private tool result", sourceVersions: [{ source: "manuscript", id: "document", revision: 1 }] };
      }
    };
    const provider = new FakeProvider([
      toolCallEvents("read", "read_context", {}),
      toolCallEvents("terminal", "finish_audit_test", { answer: "done" })
    ]);
    const evidenceTask: TaskProfile<{ secret: string }, { answer: string }> = {
      ...task,
      context: { contributors: ["focus"], availableSources: [] },
      tools: [{ toolName: "read_context", access: ["manuscript:read"], allowedEffects: ["none"] }]
    };
    const runtime = new AgentRuntime({
      provider,
      tools: [tool as ToolDefinition<unknown, unknown>],
      contextContributors: [contributor],
      executionJournal: new MemoryExecutionJournal(),
      contentReferenceStore: contentStore,
      auditLog: {
        appendAudit: async (event) => { audit.push(event); },
        readAudit: async () => audit
      }
    });

    const outcome = await runtime.start(evidenceTask, { secret: "input" }, project).result;

    expect(outcome.diagnostics.internalEvidence).toHaveLength(2);
    for (const evidence of outcome.diagnostics.internalEvidence) {
      const bytes = await contentStore.readContent(evidence.contentRef);
      expect(bytes).not.toBeNull();
      expect(createHash("sha256").update(bytes!).digest("hex")).toBe(evidence.contentHash);
      expect(evidence.visibility).toBe("model-visible");
      expect(evidence.revisions).toContainEqual({ source: "manuscript", id: "document", revision: 1 });
    }
    const evidenceAudit = audit.filter((event) => event.eventType === "evidence/issued");
    expect(evidenceAudit).toHaveLength(2);
    expect(evidenceAudit.every((event) =>
      typeof event.contentHash === "string" && (event.byteLength ?? 0) > 0 &&
      (event.tokenLength ?? 0) > 0 && event.sourceRevision === 1)).toBe(true);
  });

  it("journals prepared-request evidence even when the Provider attempt fails", async () => {
    const contentStore = new MemoryContentReferenceStore();
    const journal = new MemoryExecutionJournal();
    const contributor: ContextContributor = {
      id: "focus",
      version: "1",
      async contribute() {
        return [{
          kind: "focus-manuscript",
          content: { text: "prepared focus" },
          authority: "manuscript",
          sourceVersions: [{ source: "manuscript", id: "document", revision: 1 }]
        }];
      }
    };
    const runtime = new AgentRuntime({
      provider: new FakeProvider([]),
      tools: [],
      contextContributors: [contributor],
      executionJournal: journal,
      contentReferenceStore: contentStore,
      ids: { next: (() => { let value = 0; return () => `evidence-failure-${++value}`; })() }
    });
    const evidenceTask = { ...task, context: { contributors: ["focus"], availableSources: [] } };
    const handle = runtime.start(evidenceTask, { secret: "input" }, project);

    await expect(handle.result).rejects.toMatchObject({ code: "provider-contract" });
    const events = await journal.read("evidence-failure-1");
    expect(events.some((event) => event.type === "evidence/issued")).toBe(true);
    expect(events.findIndex((event) => event.type === "evidence/issued"))
      .toBeLessThan(events.findIndex((event) => event.type === "provider/requested"));
  });

  it("emits only fixed content-free audit and trace fields", async () => {
    const audit: RuntimeAuditEvent[] = [];
    const traces: RuntimeTraceEvent[] = [];
    const response = [
      { type: "response-start" as const },
      { type: "block-start" as const, index: 0, block: "reasoning" as const },
      { type: "reasoning-delta" as const, index: 0, value: "private hidden reasoning" },
      { type: "block-end" as const, index: 0 },
      { type: "block-start" as const, index: 1, block: "tool-call" as const },
      { type: "tool-call-start" as const, index: 1, callId: "terminal", toolName: "finish_audit_test" },
      { type: "tool-arguments-delta" as const, index: 1, raw: '{"answer":"private model text"}' },
      { type: "block-end" as const, index: 1 },
      { type: "usage" as const, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      { type: "response-end" as const, finishReason: "tool_calls" as const }
    ];
    const runtime = new AgentRuntime({
      provider: new FakeProvider([response]),
      tools: [],
      executionJournal: new MemoryExecutionJournal(),
      auditLog: {
        appendAudit: async (event) => { audit.push(event); },
        readAudit: async () => audit
      },
      traceSink: { publish: async (event) => { traces.push(event); } }
    });

    const outcome = await runtime.start(task, { secret: "private manuscript text" }, project).result;

    expect(outcome.value).toEqual({ answer: "private model text" });
    expect(audit.map((event) => event.eventType)).toEqual(expect.arrayContaining([
      "invocation/started", "provider/requested", "assistant/completed", "terminal/proposed", "invocation/completed"
    ]));
    expect(traces.map((event) => event.eventType)).toEqual(audit.map((event) => event.eventType));
    const serialized = JSON.stringify({ audit, traces });
    expect(serialized).not.toContain("private manuscript text");
    expect(serialized).not.toContain("private model text");
    expect(serialized).not.toContain("private hidden reasoning");
    expect(serialized).not.toContain("finish_audit_test\",\"rawInput");
    expect(audit.at(-1)).toMatchObject({
      eventType: "invocation/completed",
      status: "succeeded",
      totalTokens: 15,
      compactionCount: 0
    });
    expect(audit.find((event) => event.eventType === "invocation/started")?.sourceRevision).toBe(1);
    expect(audit.filter((event) => event.eventType !== "invocation/started").every((event) => event.sourceRevision === undefined)).toBe(true);
  });

  it("does not let audit or trace failures change a successful task", async () => {
    const runtime = new AgentRuntime({
      provider: new FakeProvider([toolCallEvents("terminal", "finish_audit_test", { answer: "done" })]),
      tools: [],
      executionJournal: new MemoryExecutionJournal(),
      auditLog: {
        appendAudit: vi.fn(async () => { throw new Error("audit unavailable"); }),
        readAudit: async () => []
      },
      traceSink: { publish: vi.fn(async () => { throw new Error("trace unavailable"); }) }
    });

    await expect(runtime.start(task, { secret: "safe" }, project).result)
      .resolves.toMatchObject({ value: { answer: "done" } });
  });

  it("does not wait for hanging audit or trace sinks", async () => {
    const never = new Promise<void>(() => undefined);
    const runtime = new AgentRuntime({
      provider: new FakeProvider([toolCallEvents("terminal", "finish_audit_test", { answer: "done" })]),
      tools: [],
      executionJournal: new MemoryExecutionJournal(),
      auditLog: { appendAudit: async () => await never, readAudit: async () => [] },
      traceSink: { publish: async () => await never }
    });

    const outcome = await Promise.race([
      runtime.start(task, { secret: "safe" }, project).result,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("observability blocked runtime")), 100))
    ]);
    expect(outcome.value.answer).toBe("done");
  });

  it("records normalized failure metadata without the underlying error detail", async () => {
    const audit: RuntimeAuditEvent[] = [];
    const runtime = new AgentRuntime({
      provider: new FakeProvider([]),
      tools: [],
      executionJournal: new MemoryExecutionJournal(),
      auditLog: {
        appendAudit: async (event) => { audit.push(event); },
        readAudit: async () => audit
      }
    });

    await expect(runtime.start(task, { secret: "do not record" }, project).result).rejects.toMatchObject({ code: "provider-contract" });
    expect(audit.at(-1)).toMatchObject({
      eventType: "invocation/completed",
      status: "failed",
      errorCode: "provider-contract"
    });
    expect(JSON.stringify(audit)).not.toContain("do not record");
    expect(JSON.stringify(audit)).not.toContain("Fake Provider has no remaining response");
  });

  it("keeps Provider progress ephemeral and content-free", async () => {
    const audit: RuntimeAuditEvent[] = [];
    const journal = new MemoryExecutionJournal();
    const provider = new FakeProvider([toolCallEvents("terminal", "finish_audit_test", { answer: "done" })]);
    const stream = provider.stream.bind(provider);
    provider.stream = async function* (request, context) {
      context.onProgress?.({ phase: "waiting", elapsedMs: 0 });
      context.onProgress?.({ phase: "reasoning", elapsedMs: 10, chunks: 1, frames: 1 });
      context.onProgress?.({ phase: "responding", elapsedMs: 20, chunks: 2, frames: 2 });
      yield* stream(request, context);
      context.onProgress?.({ phase: "completed", elapsedMs: 30, chunks: 3, frames: 3 });
    };
    const runtime = new AgentRuntime({
      provider,
      tools: [],
      executionJournal: journal,
      auditLog: {
        appendAudit: async (event) => { audit.push(event); },
        readAudit: async () => audit
      }
    });
    const handle = runtime.start(task, { secret: "private manuscript text" }, project);
    const activity: unknown[] = [];
    handle.subscribe((event) => activity.push(event));

    await handle.result;

    expect(activity).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "provider/progress", phase: "waiting", elapsedMs: 0 }),
      expect.objectContaining({ type: "provider/progress", phase: "reasoning", chunks: 1, frames: 1 }),
      expect.objectContaining({ type: "provider/progress", phase: "responding", chunks: 2, frames: 2 }),
      expect.objectContaining({ type: "provider/progress", phase: "completed", chunks: 3, frames: 3 })
    ]));
    expect(activity.every((event) => !JSON.stringify(event).includes("private manuscript text"))).toBe(true);
    expect((await journal.read(handle.invocationId)).some((event) => event.type === "provider/progress")).toBe(false);
    expect(audit.some((event) => event.eventType === "provider/progress")).toBe(false);
  });

  it("records deadline phase without persisting Provider error detail", async () => {
    const audit: RuntimeAuditEvent[] = [];
    const runtime = new AgentRuntime({
      provider: new FakeProvider([[
        { type: "transport-error", error: { code: "stream-idle", message: "private transport detail", retryable: false } }
      ]]),
      tools: [],
      executionJournal: new MemoryExecutionJournal(),
      auditLog: {
        appendAudit: async (event) => { audit.push(event); },
        readAudit: async () => audit
      }
    });

    await expect(runtime.start(task, { secret: "private manuscript text" }, project).result).rejects.toMatchObject({
      code: "deadline",
      deadlinePhase: "stream-idle"
    });
    expect(audit.at(-1)).toMatchObject({ errorCode: "deadline/stream-idle" });
    expect(JSON.stringify(audit)).not.toContain("private transport detail");
    expect(JSON.stringify(audit)).not.toContain("private manuscript text");
  });

  it("does not copy an untrusted unknown tool name into audit metadata", async () => {
    const audit: RuntimeAuditEvent[] = [];
    const runtime = new AgentRuntime({
      provider: new FakeProvider([
        toolCallEvents("unknown", "private model output disguised as a tool", { secret: "hidden" }),
        toolCallEvents("terminal", "finish_audit_test", { answer: "done" })
      ]),
      tools: [],
      executionJournal: new MemoryExecutionJournal(),
      auditLog: {
        appendAudit: async (event) => { audit.push(event); },
        readAudit: async () => audit
      }
    });

    await runtime.start(task, { secret: "safe" }, project).result;

    expect(JSON.stringify(audit)).not.toContain("private model output disguised as a tool");
    expect(JSON.stringify(audit)).not.toContain("hidden");
  });
});
