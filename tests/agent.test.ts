import { describe, expect, it } from "vitest";
import { AgentCore } from "../src/agent/AgentCore";
import { AgentError } from "../src/agent/AgentError";
import type { ModelGateway } from "../src/agent/ModelGateway";
import { MockModel } from "../src/agent/mockModel";
import { stuckProfile } from "../src/agent/stuckProfile";
import { createTools } from "../src/agent/tools";
import { ToolRegistry } from "../src/agent/ToolRegistry";
import { MemoryStore } from "../src/storage/MemoryStore";

describe("AgentCore", () => {
  it("uses only the Stuck task read tools before returning a question", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const agent = new AgentCore(new MockModel(), createTools(), store);
    const result = await agent.run(
      stuckProfile,
      { stage: "start" },
      {
        store,
        document,
        anchor: {
          documentId: document.id,
          revision: document.revision,
          from: 1,
          to: 5,
          quote: "从这里开始"
        }
      },
      { inputRevision: document.revision }
    );

    expect(result.steps).toBe(2);
    expect(result.tools).toEqual(["readSelection", "readNearbyText", "readAuthorNotes"]);
    expect(result.output.question).toContain("最需要确定");
    expect(stuckProfile.capabilities).not.toContain("manuscript:write");
    expect(stuckProfile.prompt).toContain("exactly one consequential focusing question");
    expect(stuckProfile.prompt).toContain("author's diagnosis of being stuck as evidence");
    expect(stuckProfile.prompt).toContain("Do not rewrite");
    expect(result.messages.map((message) => message.role)).toEqual([
      "system", "user", "assistant", "tool", "tool", "tool", "assistant"
    ]);
    expect(result.summary).toMatchObject({
      taskId: "stuck",
      taskVersion: 2,
      provider: "mock",
      model: "deterministic",
      finishReason: "stop",
      usage: { providerRequests: 2, loopCalls: 2 }
    });
    expect(store.listInvocations(document.projectId)).toEqual([
      expect.objectContaining({
        taskId: "stuck",
        promptVersion: "stuck-v3",
        schemaVersion: "stuck-output-v2",
        provider: "mock",
        model: "deterministic",
        loopCalls: 2,
        providerRequests: 2,
        toolNames: ["readSelection", "readNearbyText", "readAuthorNotes"],
        status: "succeeded",
        inputRevision: document.revision
      })
    ]);
    expect(JSON.stringify(store.listInvocations(document.projectId))).not.toContain("从这里开始");
  });

  it("enforces tool capabilities in addition to the allowlist", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const tools = new ToolRegistry();
    tools.add({
      name: "write",
      description: "Write manuscript text",
      inputSchema: { type: "object" },
      capability: "manuscript:write",
      parseInput: (input) => input,
      run: () => null
    });

    await expect(
      tools.run(
        { id: "write-1", name: "write", input: {} },
        ["write"],
        ["manuscript:read"],
        {
          store,
          document,
          anchor: { documentId: document.id, revision: 1, from: 1, to: 2, quote: "从" },
          signal: new AbortController().signal,
          deadline: Date.now() + 1_000
        }
      )
    ).rejects.toThrow("Tool capability is not allowed");
  });

  it("uses the anchor position to disambiguate repeated selected text", async () => {
    const store = new MemoryStore();
    const original = store.openProject().documents[0];
    const firstContext = `FIRST-${"a".repeat(400)}重复句`;
    const secondContext = `${"b".repeat(400)}SECOND-重复句-END`;
    const text = `${firstContext}${secondContext}`;
    const document = store.saveDocument(
      original.id,
      { schemaVersion: 1, value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] } },
      original.revision
    );
    const secondIndex = text.lastIndexOf("重复句");
    const result = await createTools().run(
      { id: "nearby", name: "readNearbyText", input: {} },
      ["readNearbyText"],
      ["manuscript:read"],
      {
        store,
        document,
        anchor: {
          documentId: document.id,
          revision: document.revision,
          from: secondIndex + 1,
          to: secondIndex + 4,
          quote: "重复句"
        },
        signal: new AbortController().signal,
        deadline: Date.now() + 1_000
      }
    );

    expect(result.output).toContain("SECOND");
    expect(result.output).not.toContain("FIRST");
  });

  it("propagates cancellation to an in-flight model call", async () => {
    const model: ModelGateway = {
      next: (request) => new Promise((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      })
    };
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const controller = new AbortController();
    const run = new AgentCore(model, createTools(), store).run(
      stuckProfile,
      { stage: "start" },
      {
        store,
        document,
        anchor: { documentId: document.id, revision: 1, from: 1, to: 6, quote: "从这里开始" }
      },
      { signal: controller.signal }
    );

    controller.abort();

    await expect(run).rejects.toMatchObject({ kind: "cancelled" });
    expect(store.listInvocations(document.projectId)).toEqual([
      expect.objectContaining({ status: "cancelled", errorKind: "cancelled" })
    ]);
  });

  it("aborts the provider when the invocation deadline expires", async () => {
    const model: ModelGateway = {
      next: (request) => new Promise((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      })
    };
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const run = new AgentCore(model, createTools(), store).run(
      { ...stuckProfile, limits: { ...stuckProfile.limits, maxTimeMs: 5 } },
      { stage: "start" },
      {
        store,
        document,
        anchor: { documentId: document.id, revision: 1, from: 1, to: 6, quote: "从这里开始" }
      }
    );

    await expect(run).rejects.toMatchObject({ kind: "deadline" });
    expect(store.listInvocations(document.projectId)).toEqual([
      expect.objectContaining({ status: "deadline", errorKind: "deadline" })
    ]);
  });

  it("records provider attempts for failed invocations without storing prompt content", async () => {
    const model: ModelGateway = {
      identity: { provider: "deepseek", model: "deepseek-chat" },
      next: async () => {
        throw new AgentError("rate-limit", "limited", true).withProviderUsage(2, 11, 0, 11);
      }
    };
    const store = new MemoryStore();
    const document = store.openProject().documents[0];

    await expect(new AgentCore(model, createTools(), store).run(
      stuckProfile,
      { stage: "start", secret: "must-not-be-recorded" },
      {
        store,
        document,
        anchor: { documentId: document.id, revision: 1, from: 1, to: 6, quote: "从这里开始" }
      }
    )).rejects.toMatchObject({ kind: "rate-limit" });

    expect(store.listInvocations(document.projectId)).toEqual([
      expect.objectContaining({
        provider: "deepseek",
        model: "deepseek-chat",
        providerRequests: 2,
        inputTokens: 11,
        status: "failed",
        errorKind: "rate-limit"
      })
    ]);
    expect(JSON.stringify(store.listInvocations(document.projectId))).not.toContain("must-not-be-recorded");
  });
});
