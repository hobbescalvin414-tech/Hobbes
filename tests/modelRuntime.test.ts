import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { JsonValue } from "../src/shared/json";
import { ModelRuntime } from "../src/main/modelRuntime";
import { AgentRuntime, FakeProvider, MemoryExecutionJournal, defineSchema, toolCallEvents } from "../src/runtime";
import type { ProviderEvent, TaskProfile } from "../src/runtime/types";
import { probeModel } from "../src/main/modelProbe";

const empty = defineSchema("1", z.object({}).strict());
const answer = defineSchema("1", z.object({ answer: z.string() }).strict());
const task: TaskProfile<Record<string, never>, { answer: string }> = {
  id: "binding-test", version: "1", input: empty, objective: "synthetic", instructions: [],
  context: { contributors: [], availableSources: [] }, tools: [],
  primaryTerminal: { name: "finish_test", description: "finish", input: answer }, providerRequirements: ["native-tools"],
  activityMappingKey: "test", turns: { maxToolTurns: 2, maxTerminalAttempts: 2, proseResponse: "finalize" }
};
const project = { projectId: "synthetic", currentDocumentId: "synthetic", currentDocumentRevision: 1 };

describe("model runtime binding and private state", () => {
  it("captures the old provider before the first microtask and keeps its repair round after a switch", async () => {
    const prose: ProviderEvent[] = [
      { type: "response-start" }, { type: "block-start", index: 0, block: "text" },
      { type: "text-delta", index: 0, text: "intermediate" }, { type: "block-end", index: 0 }, { type: "response-end", finishReason: "stop" }
    ];
    const old = new FakeProvider([prose, toolCallEvents("old", "finish_test", { answer: "old" })]);
    const next = new FakeProvider([toolCallEvents("new", "finish_test", { answer: "new" })]);
    let active = old;
    const runner = new ModelRuntime(() => active, { tools: [], executionJournal: new MemoryExecutionJournal() });
    const first = runner.start(task, {}, project);
    active = next;
    expect((await first.result).value.answer).toBe("old");
    expect(old.requests).toHaveLength(2);
    expect(old.requests[1].tools).toEqual([]);
    expect(next.requests).toHaveLength(0);
    expect((await runner.start(task, {}, project).result).value.answer).toBe("new");
  });

  it("preserves ordered opaque JSON in continuation, excluding it from the journal", async () => {
    const secret: JsonValue = { provider: "fake", items: [{ type: "thinking", signature: "private-signature", thinking: "hidden-thinking" }, { order: [1, 2] }] };
    const provider = new FakeProvider([[
      { type: "response-start" }, { type: "opaque-block", index: 0, value: secret },
      { type: "block-start", index: 1, block: "text" }, { type: "text-delta", index: 1, text: "intermediate" },
      { type: "block-end", index: 1 }, { type: "response-end", finishReason: "stop" }
    ], toolCallEvents("done", "finish_test", { answer: "done" })]);
    const journal = new MemoryExecutionJournal();
    const result = await new AgentRuntime({ provider, tools: [], executionJournal: journal }).start(task, {}, project).result;
    const assistant = provider.requests[1].messages.find((message) => message.role === "assistant");
    expect(assistant?.content).toContainEqual({ type: "opaque", value: secret });
    const persisted = JSON.stringify(await journal.read(result.diagnostics.invocationId));
    expect(persisted).not.toContain("private-signature");
    expect(persisted).not.toContain("hidden-thinking");
  });

  it("rejects duplicate private block identities atomically", async () => {
    const provider = new FakeProvider([[
      { type: "response-start" }, { type: "opaque-block", index: 0, value: {} },
      { type: "opaque-block", index: 0, value: {} }, { type: "response-end", finishReason: "stop" }
    ]]);
    await expect(new AgentRuntime({ provider, tools: [], executionJournal: new MemoryExecutionJournal() }).start(task, {}, project).result).rejects.toMatchObject({ code: "provider-contract" });
  });

  it("does not promote arbitrary provider errors into probe output", async () => {
    const provider = new FakeProvider([[{ type: "transport-error", error: { code: "provider", message: "private-key-and-body", retryable: false } }]]);
    const result = await probeModel(provider, new AbortController().signal);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private-key-and-body");
  });
});
