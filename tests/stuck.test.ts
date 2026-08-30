import { describe, expect, it } from "vitest";
import { AgentCore } from "../src/agent/AgentCore";
import type { ModelGateway, ModelRequest, ModelStep } from "../src/agent/ModelGateway";
import { MockModel } from "../src/agent/mockModel";
import { createTools } from "../src/agent/tools";
import { StuckService } from "../src/app/stuckService";
import { MemoryStore } from "../src/storage/MemoryStore";

describe("StuckService", () => {
  it("does not persist a draft until the author confirms it", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const originalContent = structuredClone(document.content);
    const service = new StuckService(store, new AgentCore(new MockModel(), createTools()));

    const question = await service.start({
      documentId: document.id,
      from: 1,
      to: 6,
      quote: "从这里开始",
      difficulty: "我不知道怎样自然地转入下一个场景"
    });
    const draft = await service.reply(question.sessionId, "先明确人物为什么不愿意离开");

    expect(draft.draft.text).toContain("人物为什么不愿意离开");
    expect(store.listAnnotations(document.id)).toEqual([]);
    expect(store.getDocument(document.id)?.content).toEqual(originalContent);

    const intent = service.save(question.sessionId, draft.draftId);

    expect(intent.annotation.kind).toBe("author-intent");
    expect(store.listAnnotations(document.id)).toHaveLength(1);
    expect(store.getDocument(document.id)?.content).toEqual(originalContent);
  });

  it("rejects a draft after the manuscript revision changes", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const service = new StuckService(store, new AgentCore(new MockModel(), createTools()));
    const question = await service.start({
      documentId: document.id,
      from: 1,
      to: 6,
      quote: "从这里开始",
      difficulty: "这个停顿会不会太突兀"
    });
    const draft = await service.reply(question.sessionId, "保留这个停顿");

    store.saveDocument(document.id, document.content, document.revision);

    expect(() => service.save(draft.sessionId, draft.draftId)).toThrow("Document changed");
    expect(store.listAnnotations(document.id)).toEqual([]);
  });

  it("carries the author's original difficulty and first response into the second invocation", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const seen: unknown[] = [];
    const mock = new MockModel();
    const model: ModelGateway = {
      next(request) {
        const user = request.messages.find((message) => message.role === "user");
        if (user?.role === "user") seen.push(JSON.parse(user.content));
        return mock.next(request);
      }
    };
    const service = new StuckService(store, new AgentCore(model, createTools()));
    const question = await service.start({
      documentId: document.id,
      from: 1,
      to: 6,
      quote: "从这里开始",
      difficulty: "我不知道怎样把背景自然地告诉读者"
    });

    await service.reply(question.sessionId, "先让人物的行动带出背景");

    expect(seen.at(-1)).toMatchObject({
      stage: "reply",
      authorDifficulty: "我不知道怎样把背景自然地告诉读者",
      recognition: question.recognition,
      question: question.question,
      authorReply: "先让人物的行动带出背景"
    });
  });

  it("rejects concurrent replies and validates the displayed draft before saving", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    let releaseReply: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { releaseReply = resolve; });
    const mock = new MockModel();
    const model: ModelGateway = {
      async next(request: ModelRequest): Promise<ModelStep> {
        const user = request.messages.find((message) => message.role === "user");
        const input = user?.role === "user" ? JSON.parse(user.content) as { stage?: string } : {};
        if (input.stage === "reply" && request.messages.some((message) => message.role === "tool")) await gate;
        return mock.next(request);
      }
    };
    const service = new StuckService(store, new AgentCore(model, createTools()));
    const question = await service.start({
      documentId: document.id,
      from: 1,
      to: 6,
      quote: "从这里开始",
      difficulty: "我卡在场景过渡"
    });
    const first = service.reply(question.sessionId, "保留停顿");

    await expect(service.reply(question.sessionId, "另一份回答")).rejects.toThrow("already being processed");
    releaseReply?.();
    const draft = await first;
    expect(() => service.save(draft.sessionId, "another-draft")).toThrow("does not match");
    expect(store.listAnnotations(document.id)).toEqual([]);
    expect(service.save(draft.sessionId, draft.draftId).annotation.kind).toBe("author-intent");
  });

  it("does not leave a draft when a session is discarded during a reply", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    let releaseReply: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { releaseReply = resolve; });
    const mock = new MockModel();
    const model: ModelGateway = {
      async next(request): Promise<ModelStep> {
        const user = request.messages.find((message) => message.role === "user");
        const input = user?.role === "user" ? JSON.parse(user.content) as { stage?: string } : {};
        if (input.stage === "reply" && request.messages.some((message) => message.role === "tool")) await gate;
        return mock.next(request);
      }
    };
    const service = new StuckService(store, new AgentCore(model, createTools()));
    const question = await service.start({
      documentId: document.id,
      from: 1,
      to: 6,
      quote: "从这里开始",
      difficulty: "我卡住了"
    });
    const reply = service.reply(question.sessionId, "回答");
    service.discard(question.sessionId);
    releaseReply?.();

    await expect(reply).rejects.toThrow("was closed");
    expect(() => service.save(question.sessionId, "missing")).toThrow("not found");
  });

  it("discards a start result when the manuscript changes during the invocation", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    let markEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const mock = new MockModel();
    const model: ModelGateway = {
      async next(request): Promise<ModelStep> {
        if (request.messages.some((message) => message.role === "tool")) {
          markEntered();
          await gate;
        }
        return mock.next(request);
      }
    };
    const service = new StuckService(store, new AgentCore(model, createTools()));
    const started = service.start({
      documentId: document.id,
      from: 1,
      to: 6,
      quote: "从这里开始",
      difficulty: "这里怎么继续",
      sessionId: "stale-start"
    });
    const rejected = expect(started).rejects.toThrow("Document changed");

    await entered;
    store.saveDocument(document.id, document.content, document.revision);
    release();

    await rejected;
    expect(() => service.save("stale-start", "missing")).toThrow("not found");
  });

  it("discards a reply result when the manuscript changes during the invocation", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    let markEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const mock = new MockModel();
    const model: ModelGateway = {
      async next(request): Promise<ModelStep> {
        const user = request.messages.find((message) => message.role === "user");
        const input = user?.role === "user" ? JSON.parse(user.content) as { stage?: string } : {};
        if (input.stage === "reply" && request.messages.some((message) => message.role === "tool")) {
          markEntered();
          await gate;
        }
        return mock.next(request);
      }
    };
    const service = new StuckService(store, new AgentCore(model, createTools()));
    const question = await service.start({
      documentId: document.id,
      from: 1,
      to: 6,
      quote: "从这里开始",
      difficulty: "这里怎么继续"
    });
    const replied = service.reply(question.sessionId, "保留停顿");
    const rejected = expect(replied).rejects.toThrow("Document changed");

    await entered;
    store.saveDocument(document.id, document.content, document.revision);
    release();

    await rejected;
    expect(() => service.save(question.sessionId, "missing")).toThrow("not found");
  });

  it("persists memory only when the candidate cites the author's current reply", async () => {
    const run = async (
      authorQuote: string,
      statement = "直到最后一节才揭示璇的结局。",
      topicKey = "ending-reveal"
    ) => {
      const store = new MemoryStore();
      const document = store.openProject().documents[0];
      const mock = new MockModel();
      const model: ModelGateway = {
        async next(request): Promise<ModelStep> {
          const user = request.messages.find((message) => message.role === "user");
          const input = user?.role === "user" ? JSON.parse(user.content) as { stage?: string } : {};
          if (input.stage !== "reply" || !request.messages.some((message) => message.role === "tool")) {
            return mock.next(request);
          }
          const output = {
            intent: "将死亡信息留到最后一节揭示。",
            memoryCandidate: {
              topicKey,
              kind: "constraint",
              statement,
              certainty: "likely",
              authorQuote
            }
          };
          const calls = [{ id: "complete-intent", name: "propose_author_intent", input: output }];
          return {
            type: "tools",
            calls,
            message: { role: "assistant", content: null, toolCalls: calls },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, providerRequests: 1 },
            provenance: { provider: "test", model: "test" },
            finishReason: "tool_calls"
          };
        }
      };
      const service = new StuckService(store, new AgentCore(model, createTools()));
      const question = await service.start({
        documentId: document.id,
        from: 1,
        to: 6,
        quote: "从这里开始",
        difficulty: "我想控制信息披露"
      });
      const draft = await service.reply(question.sessionId, "我想直到最后一节才揭示璇的结局。");
      return { store, document, saved: service.save(question.sessionId, draft.draftId), draft };
    };

    const explicit = await run("直到最后一节才揭示璇的结局。");
    expect(explicit.draft.memoryCandidate).toMatchObject({ certainty: "confirmed", sourceRevision: explicit.document.revision });
    expect(explicit.saved.memory.items).toHaveLength(1);
    expect(explicit.saved.memoryUpdate?.item.source).toBe("stuck-author");

    const inferred = await run("作者没有说过的隐藏意图");
    expect(inferred.draft.memoryCandidate).toBeNull();
    expect(inferred.saved.memory.items).toEqual([]);

    const forgedWithShortQuote = await run("最后", "模型擅自改写成的全局结局安排");
    expect(forgedWithShortQuote.draft.memoryCandidate).toBeNull();
    expect(forgedWithShortQuote.saved.memory.items).toEqual([]);

    const shortVerbatim = await run("我", "我");
    expect(shortVerbatim.draft.memoryCandidate).toBeNull();
    expect(shortVerbatim.saved.memory.items).toEqual([]);

    await expect(run("直到最后一节才揭示璇的结局。", undefined, "   ")).rejects.toMatchObject({ kind: "validation" });
  });
});
