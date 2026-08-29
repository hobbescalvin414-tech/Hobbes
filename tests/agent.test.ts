import { describe, expect, it } from "vitest";
import { AgentCore } from "../src/agent/AgentCore";
import { AgentError } from "../src/agent/AgentError";
import type { ModelGateway, ModelRequest, ModelStep } from "../src/agent/ModelGateway";
import { MockModel } from "../src/agent/mockModel";
import { stuckProfile } from "../src/agent/stuckProfile";
import { createTools } from "../src/agent/tools";
import { ToolRegistry } from "../src/agent/ToolRegistry";
import type { ToolCall } from "../src/agent/ToolRegistry";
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
    expect(result.tools).toEqual(["readSelection", "readNearbyText", "readAuthorNotes", "present_stuck_question"]);
    expect(result.output.question).toContain("最需要确定");
    expect(stuckProfile.capabilities).not.toContain("manuscript:write");
    expect(stuckProfile.prompt).toContain("exactly one consequential focusing question");
    expect(stuckProfile.prompt).toContain("author's diagnosis of being stuck as evidence");
    expect(stuckProfile.prompt).toContain("Do not rewrite");
    expect(result.messages.map((message) => message.role)).toEqual([
      "system", "user", "assistant", "tool", "tool", "tool", "assistant"
    ]);
    expect(result.summary).toMatchObject({
      taskId: "stuck-question",
      taskVersion: 3,
      provider: "mock",
      model: "deterministic",
      finishReason: "tool_calls",
      usage: { providerRequests: 2, loopCalls: 2 }
    });
    expect(store.listInvocations(document.projectId)).toEqual([
      expect.objectContaining({
        taskId: "stuck-question",
        promptVersion: "stuck-question-v1",
        schemaVersion: "present-stuck-question-v1",
        provider: "mock",
        model: "deterministic",
        loopCalls: 2,
        providerRequests: 2,
        toolNames: ["readSelection", "readNearbyText", "readAuthorNotes", "present_stuck_question"],
        status: "succeeded",
        inputRevision: document.revision
      })
    ]);
    expect(JSON.stringify(store.listInvocations(document.projectId))).not.toContain("从这里开始");
  });

  it("returns invalid completion input to the model with the same call ID and accepts a repair", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const requests: ModelRequest[] = [];
    const model: ModelGateway = {
      async next(request): Promise<ModelStep> {
        requests.push(request);
        const repaired = request.messages.some((message) => message.role === "tool" && message.isError);
        if (repaired) {
          return modelTools({
            id: "repair-2",
            name: "present_stuck_question",
            input: { recognition: "这段建立了停顿。", question: "这个停顿要隐藏什么？" }
          });
        }
        return modelTools({ id: "broken-1", name: "present_stuck_question", input: { question: "这个停顿要隐藏什么？" } });
      }
    };

    const result = await new AgentCore(model, createTools()).run(
      stuckProfile,
      { stage: "start" },
      agentContext(store, document)
    );

    expect(result.output.recognition).toBe("这段建立了停顿。");
    expect(result.steps).toBe(2);
    const error = requests[1]?.messages.find((message) => message.role === "tool");
    expect(error).toMatchObject({ role: "tool", callId: "broken-1", name: "present_stuck_question", isError: true });
    expect(JSON.stringify(error)).toContain("recognition");
  });

  it("returns read-tool validation failures to the model instead of ending the invocation", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    let secondRequest: ModelRequest | undefined;
    const model: ModelGateway = {
      async next(request): Promise<ModelStep> {
        const toolError = request.messages.find((message) => message.role === "tool" && message.isError);
        if (!toolError) return modelTools({ id: "read-1", name: "readSelection", input: { unexpected: true } });
        secondRequest = request;
        return modelTools({
          id: "complete-1",
          name: "present_stuck_question",
          input: { recognition: "这段建立了停顿。", question: "这个停顿要隐藏什么？" }
        });
      }
    };

    await expect(new AgentCore(model, createTools()).run(
      stuckProfile,
      { stage: "start" },
      agentContext(store, document)
    )).resolves.toMatchObject({ output: { recognition: "这段建立了停顿。" } });
    expect(secondRequest?.messages).toContainEqual(expect.objectContaining({
      role: "tool",
      callId: "read-1",
      name: "readSelection",
      isError: true
    }));
    expect(JSON.stringify(secondRequest?.messages)).toContain("Tool input must be an empty object");
  });

  it("bounds repeated schema repairs", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    let calls = 0;
    const model: ModelGateway = {
      async next(): Promise<ModelStep> {
        calls += 1;
        return modelTools({ id: `broken-${calls}`, name: "present_stuck_question", input: { question: "缺少 recognition" } });
      }
    };

    await expect(new AgentCore(model, createTools()).run(
      stuckProfile,
      { stage: "start" },
      agentContext(store, document)
    )).rejects.toMatchObject({ kind: "validation" });
    expect(calls).toBe(3);
  });

  it("requires the terminal tool when the model emits plain text", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    let calls = 0;
    let repairedRequest: ModelRequest | undefined;
    const model: ModelGateway = {
      async next(request): Promise<ModelStep> {
        calls += 1;
        if (calls === 1) {
          return {
            ...modelBase(),
            type: "done",
            output: "I forgot the tool",
            message: { role: "assistant", content: "I forgot the tool", toolCalls: [] }
          };
        }
        repairedRequest = { ...request, messages: [...request.messages] };
        return modelTools({
          id: "complete-1",
          name: "present_stuck_question",
          input: { recognition: "这段建立了停顿。", question: "这个停顿要隐藏什么？" }
        });
      }
    };

    await new AgentCore(model, createTools()).run(stuckProfile, { stage: "start" }, agentContext(store, document));
    const repair = repairedRequest?.messages.findLast((message) => message.role === "user");
    expect(repair).toMatchObject({ role: "user" });
    expect((repair as { content?: string }).content).toContain("present_stuck_question");
  });

  it("reserves a completion-only call after the exploration budget is exhausted", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const offeredToolNames: string[][] = [];
    const model: ModelGateway = {
      async next(request): Promise<ModelStep> {
        const names = request.tools.map((tool) => tool.name);
        offeredToolNames.push(names);
        const readTool = request.tools.find((tool) => tool.name !== "present_stuck_question");
        if (readTool) return modelTools({ id: `read-${offeredToolNames.length}`, name: readTool.name, input: {} });
        return modelTools({
          id: "complete",
          name: "present_stuck_question",
          input: { recognition: "这段建立了停顿。", question: "这个停顿要隐藏什么？" }
        });
      }
    };

    const result = await new AgentCore(model, createTools(), store).run(
      stuckProfile,
      { stage: "start" },
      agentContext(store, document)
    );

    expect(result.steps).toBe(6);
    expect(offeredToolNames.at(-1)).toEqual(["present_stuck_question"]);
    expect(result.history.at(-1)).toMatchObject({
      mode: "complete",
      toolCalls: [{ name: "present_stuck_question", outcome: "completed" }]
    });
  });

  it("removes a bounded read tool after it succeeds", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    let calls = 0;
    let secondRequest: ModelRequest | undefined;
    const model: ModelGateway = {
      async next(request): Promise<ModelStep> {
        calls += 1;
        if (calls === 1) return modelTools({ id: "read", name: "readSelection", input: {} });
        secondRequest = request;
        return modelTools({
          id: "complete",
          name: "present_stuck_question",
          input: { recognition: "这段建立了停顿。", question: "这个停顿要隐藏什么？" }
        });
      }
    };

    await new AgentCore(model, createTools()).run(stuckProfile, { stage: "start" }, agentContext(store, document));

    expect(secondRequest?.tools.map((tool) => tool.name)).not.toContain("readSelection");
  });

  it("records a content-free step trace and final error for failed invocations", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const model: ModelGateway = {
      async next(): Promise<ModelStep> {
        return {
          ...modelBase(),
          type: "done",
          output: "unstructured text",
          message: { role: "assistant", content: "unstructured text", toolCalls: [] }
        };
      }
    };

    await expect(new AgentCore(model, createTools(), store).run(
      { ...stuckProfile, limits: { ...stuckProfile.limits, maxRepairAttempts: 0 } },
      { stage: "start", secret: "must-not-be-recorded" },
      agentContext(store, document)
    )).rejects.toMatchObject({ kind: "validation" });

    const [record] = store.listInvocations(document.projectId);
    expect(record).toMatchObject({
      errorKind: "validation",
      errorMessage: "Model could not produce a valid task result",
      trace: [
        { number: 1, mode: "explore", finishReason: "tool_calls", toolCalls: [] },
        { number: 2, mode: "complete", finishReason: "tool_calls", toolCalls: [] }
      ]
    });
    expect(JSON.stringify(record)).not.toContain("unstructured text");
    expect(JSON.stringify(record)).not.toContain("must-not-be-recorded");
  });

  it("keeps completion repair capacity after exploration errors", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    let calls = 0;
    const model: ModelGateway = {
      async next(): Promise<ModelStep> {
        calls += 1;
        if (calls === 1) return modelTools({ id: "bad-read-1", name: "readSelection", input: { extra: true } });
        if (calls === 2) return modelTools({ id: "bad-read-2", name: "readNearbyText", input: { extra: true } });
        if (calls === 3) {
          return modelTools({ id: "bad-completion", name: "present_stuck_question", input: { question: "缺少 recognition" } });
        }
        return modelTools({
          id: "good-completion",
          name: "present_stuck_question",
          input: { recognition: "这段建立了停顿。", question: "这个停顿要隐藏什么？" }
        });
      }
    };

    const result = await new AgentCore(model, createTools()).run(
      { ...stuckProfile, limits: { ...stuckProfile.limits, maxExplorationSteps: 2 } },
      { stage: "start" },
      agentContext(store, document)
    );

    expect(calls).toBe(4);
    expect(result.output.recognition).toBe("这段建立了停顿。");
    expect(result.history.slice(2).map((step) => step.mode)).toEqual(["complete", "complete"]);
  });

  it("falls back to completion-only mode when the model keeps requesting an exhausted read tool", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const offeredToolNames: string[][] = [];
    let calls = 0;
    const model: ModelGateway = {
      async next(request): Promise<ModelStep> {
        calls += 1;
        offeredToolNames.push(request.tools.map((tool) => tool.name));
        if (calls <= 4) {
          return modelTools({ id: `memory-${calls}`, name: "readProjectMemory", input: {} });
        }
        return modelTools({
          id: "complete",
          name: "present_stuck_question",
          input: { recognition: "这段把问题集中在主人公的判断上。", question: "你更想让读者相信他的判断，还是察觉他的误判？" }
        });
      }
    };

    const result = await new AgentCore(model, createTools()).run(
      stuckProfile,
      { stage: "start" },
      agentContext(store, document)
    );

    expect(result.output.recognition).toContain("主人公的判断");
    expect(result.history.map((step) => step.mode)).toEqual(["explore", "explore", "explore", "explore", "complete"]);
    expect(offeredToolNames.at(-1)).toEqual(["present_stuck_question"]);
    expect(result.history.slice(1, 4).flatMap((step) => step.toolCalls)).toEqual([
      { name: "readProjectMemory", outcome: "rejected" },
      { name: "readProjectMemory", outcome: "rejected" },
      { name: "readProjectMemory", outcome: "rejected" }
    ]);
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

function agentContext(store: MemoryStore, document: ReturnType<MemoryStore["openProject"]>["documents"][number]) {
  return {
    store,
    document,
    anchor: { documentId: document.id, revision: document.revision, from: 1, to: 6, quote: "从这里开始" }
  };
}

function modelBase() {
  return {
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, providerRequests: 1 },
    provenance: { provider: "test", model: "test" },
    finishReason: "tool_calls",
    message: { role: "assistant" as const, content: null, toolCalls: [] }
  };
}

function modelTools(call: ToolCall): ModelStep {
  const calls = [call];
  return {
    ...modelBase(),
    type: "tools",
    calls,
    message: { role: "assistant", content: null, toolCalls: calls }
  };
}
