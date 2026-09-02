import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FileModelConfigSource } from "../src/main/modelConfig";
import { RuntimeStuckService } from "../src/app/runtimeStuck";
import { MemoryService } from "../src/app/memory/MemoryService";
import { stuckSessionContextContributor } from "../src/runtime/stuckTasks";
import { MemoryStore } from "../src/storage/MemoryStore";
import {
  AgentRuntime,
  DeepSeekChatAdapter,
  MemoryExecutionJournal,
  createProjectContextContributors,
  createMemoryTools,
  createProjectReadTools,
  createStoreProjectReader,
  defineSchema,
  type ProviderAdapter,
  type ToolDefinition
} from "../src/runtime";

const live = process.env.RUN_DEEPSEEK_SMOKE === "1" ? describe : describe.skip;

live("DeepSeek Runtime live smoke", () => {
  it("streams a synthetic read-tool round into a dedicated terminal action", async () => {
    const configPath = process.env.HOBBES_MODEL_CONFIG
      ?? join(homedir(), "Library", "Application Support", "Hobbes", "config.json");
    const config = await new FileModelConfigSource(configPath).load();
    const provider = new DeepSeekChatAdapter(config);
    const journal = new MemoryExecutionJournal();
    const empty = defineSchema("1", z.object({}).strict());
    const readOutput = defineSchema("1", z.object({ text: z.string() }).strict());
    const terminal = defineSchema("1", z.object({ answer: z.string().min(1).max(120) }).strict());
    const readTool: ToolDefinition<Record<string, never>, { text: string }> = {
      name: "inspect_synthetic_text",
      version: "1",
      description: "Read the synthetic literary test passage. Call this before finishing.",
      input: empty,
      output: readOutput,
      access: ["manuscript:read"],
      effect: "none",
      authority: "observe",
      approval: "never",
      parallelSafety: "parallel-safe",
      idempotency: "idempotent",
      repeatability: "repeatable",
      async run() {
        return { text: "雨停后，纸船停在石阶旁。远处的钟响了两次。" };
      }
    };
    const runtime = new AgentRuntime({
      provider,
      tools: [readTool as ToolDefinition<unknown, unknown>],
      executionJournal: journal
    });

    const outcome = await runtime.start({
      id: "deepseek-live-smoke",
      version: "1",
      input: empty,
      objective: "First call inspect_synthetic_text. Then summarize its concrete image in one short sentence.",
      instructions: [{ id: "synthetic", text: "This is synthetic test text, not a user manuscript. Do not add facts." }],
      context: { contributors: [], availableSources: [] },
      tools: [{ toolName: "inspect_synthetic_text", access: ["manuscript:read"], allowedEffects: ["none"] }],
      primaryTerminal: { name: "finish_smoke", description: "Return the one-sentence synthetic observation", input: terminal },
      providerRequirements: ["native-tools", "streaming-tool-arguments"],
      activityMappingKey: "smoke",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    }, {}, { projectId: "synthetic", currentDocumentId: "synthetic-chapter", currentDocumentRevision: 1 }).result;

    expect(outcome.value.answer.length).toBeGreaterThan(0);
    expect(outcome.diagnostics.toolTrace).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: "inspect_synthetic_text", outcome: "ok" }),
      expect.objectContaining({ toolName: "finish_smoke", outcome: "ok" })
    ]));
    expect(outcome.diagnostics.usage.providerRequests).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(await journal.read(outcome.diagnostics.invocationId))).not.toContain(config.apiKey);
  }, 90_000);

  it("runs the production-shaped two-phase Stuck flow on synthetic literary text", async () => {
    const configPath = process.env.HOBBES_MODEL_CONFIG
      ?? join(homedir(), "Library", "Application Support", "Hobbes", "config.json");
    const config = await new FileModelConfigSource(configPath).load();
    const provider = new DeepSeekChatAdapter(config);
    const store = new MemoryStore();
    const initial = store.openProject().documents[0];
    const synthetic = "雨停以后，旧车铃在空巷里响了两次。女孩把纸船放进水沟，却没有看它漂向哪里。";
    const document = store.saveDocument(initial.id, {
      schemaVersion: 1,
      value: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: synthetic }] }] }
    }, initial.revision);
    const before = structuredClone(document.content);
    const reader = createStoreProjectReader(store);
    const memory = new MemoryService(store);
    const runtime = new AgentRuntime({
      provider,
      tools: [...createProjectReadTools(reader), ...createMemoryTools(memory)],
      contextContributors: [...createProjectContextContributors(reader), stuckSessionContextContributor],
      executionJournal: new MemoryExecutionJournal()
    });
    const service = new RuntimeStuckService(store, runtime, memory);

    const question = await service.start({
      documentId: document.id,
      from: 1,
      to: 18,
      quote: "雨停以后，旧车铃在空巷里响了两次。",
      difficulty: "我想让这个意象推动人物选择，而不是只做氛围。"
    });
    const draft = await service.reply(question.sessionId, "让她是否追随纸船成为下一步行动的分岔点。");
    const saved = service.save(question.sessionId, draft.draftId);

    expect(question.recognition.length).toBeGreaterThan(0);
    expect(question.question.length).toBeGreaterThan(0);
    expect(draft.draft.text.length).toBeGreaterThan(0);
    expect(saved.annotation.kind).toBe("author-note");
    expect(store.getDocument(document.id)?.content).toEqual(before);
  }, 180_000);

  it("cancels a real streamed request without producing a terminal result", async () => {
    const configPath = process.env.HOBBES_MODEL_CONFIG
      ?? join(homedir(), "Library", "Application Support", "Hobbes", "config.json");
    const config = await new FileModelConfigSource(configPath).load();
    const provider = new DeepSeekChatAdapter(config);
    const empty = defineSchema("1", z.object({}).strict());
    const runtime = new AgentRuntime({ provider, tools: [], executionJournal: new MemoryExecutionJournal() });
    const handle = runtime.start({
      id: "deepseek-cancel-smoke",
      version: "1",
      input: empty,
      objective: "Inspect the synthetic situation carefully, then call finish_cancel_smoke.",
      instructions: [{ id: "synthetic", text: "A paper boat waits beside a rain-dark stair. This is synthetic test content." }],
      context: { contributors: [], availableSources: [] },
      tools: [],
      primaryTerminal: { name: "finish_cancel_smoke", description: "Finish", input: empty },
      providerRequirements: ["native-tools"],
      activityMappingKey: "smoke",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    }, {}, { projectId: "synthetic", currentDocumentId: "synthetic", currentDocumentRevision: 1 });
    handle.subscribe((event) => {
      if (event.type === "provider/requested") setTimeout(() => handle.cancel("synthetic cancellation"), 10);
    });

    await expect(handle.result).rejects.toMatchObject({ code: "cancelled" });
  }, 90_000);

  it("feeds a real tool error back before a successful terminal action", async () => {
    const configPath = process.env.HOBBES_MODEL_CONFIG
      ?? join(homedir(), "Library", "Application Support", "Hobbes", "config.json");
    const config = await new FileModelConfigSource(configPath).load();
    const provider = new DeepSeekChatAdapter(config);
    const journal = new MemoryExecutionJournal();
    const empty = defineSchema("1", z.object({}).strict());
    const inspectInput = defineSchema("1", z.object({ attempt: z.number().int() }).strict());
    const inspectOutput = defineSchema("1", z.object({ observation: z.string() }).strict());
    const terminal = defineSchema("1", z.object({ answer: z.string().min(1).max(120) }).strict());
    const inspect: ToolDefinition<{ attempt: number }, { observation: string }> = {
      name: "inspect_after_error",
      version: "1",
      description: "Call first with attempt 0. After the returned error, call again with attempt 1.",
      input: inspectInput,
      output: inspectOutput,
      access: ["manuscript:read"],
      effect: "none",
      authority: "observe",
      approval: "never",
      parallelSafety: "sequential",
      idempotency: "idempotent",
      repeatability: "repeatable",
      async validate(value) {
        return value.attempt === 0
          ? { ok: false, code: "synthetic-retry", message: "Retry with attempt 1", retryableByModel: true }
          : { ok: true };
      },
      async run() { return { observation: "The bell and paper boat create a choice after the rain." }; }
    };
    const runtime = new AgentRuntime({
      provider,
      tools: [inspect as ToolDefinition<unknown, unknown>],
      executionJournal: journal
    });
    const outcome = await runtime.start({
      id: "deepseek-error-feedback-smoke",
      version: "1",
      input: empty,
      objective: "Call inspect_after_error with attempt 0. Follow its error exactly, then call finish_error_smoke.",
      instructions: [{ id: "synthetic", text: "Use only the synthetic bell and paper-boat observation." }],
      context: { contributors: [], availableSources: [] },
      tools: [{ toolName: "inspect_after_error", access: ["manuscript:read"], allowedEffects: ["none"] }],
      primaryTerminal: { name: "finish_error_smoke", description: "Finish after the successful retry", input: terminal },
      providerRequirements: ["native-tools", "streaming-tool-arguments"],
      activityMappingKey: "smoke",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    }, {}, { projectId: "synthetic", currentDocumentId: "synthetic", currentDocumentRevision: 1 }).result;

    expect(outcome.diagnostics.toolTrace).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: "inspect_after_error", outcome: "rejected" }),
      expect.objectContaining({ toolName: "inspect_after_error", outcome: "ok" }),
      expect.objectContaining({ toolName: "finish_error_smoke", outcome: "ok" })
    ]));
  }, 120_000);

  it("continues after real streamed intermediate text before terminal completion", async () => {
    const configPath = process.env.HOBBES_MODEL_CONFIG
      ?? join(homedir(), "Library", "Application Support", "Hobbes", "config.json");
    const config = await new FileModelConfigSource(configPath).load();
    const inner = new DeepSeekChatAdapter(config);
    let calls = 0;
    const provider: ProviderAdapter = {
      id: inner.id,
      model: inner.model,
      capabilities: (model) => inner.capabilities(model),
      countTokens: (request) => inner.countTokens(request),
      stream(request, context) {
        calls += 1;
        return inner.stream({ ...request, toolChoice: calls === 1 ? "none" as never : "auto" }, context);
      }
    };
    const journal = new MemoryExecutionJournal();
    const empty = defineSchema("1", z.object({}).strict());
    const terminal = defineSchema("1", z.object({ answer: z.string().min(1) }).strict());
    const runtime = new AgentRuntime({ provider, tools: [], executionJournal: journal });
    const outcome = await runtime.start({
      id: "deepseek-intermediate-text-smoke",
      version: "1",
      input: empty,
      objective: "On the first turn output only the plain text '正在检查。' and do not call a tool. After the runtime reminder, call finish_intermediate_smoke.",
      instructions: [{ id: "synthetic", text: "This is a transport test with no manuscript content." }],
      context: { contributors: [], availableSources: [] },
      tools: [],
      primaryTerminal: { name: "finish_intermediate_smoke", description: "Finish after the intermediate text", input: terminal },
      providerRequirements: ["native-tools"],
      activityMappingKey: "smoke",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    }, {}, { projectId: "synthetic", currentDocumentId: "synthetic", currentDocumentRevision: 1 }).result;

    const assistantEvents = (await journal.read(outcome.diagnostics.invocationId)).filter((event) => event.type === "assistant/completed");
    expect(assistantEvents.some((event) => JSON.stringify(event.payload).includes('"type":"text"'))).toBe(true);
    expect(outcome.diagnostics.usage.providerRequests).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it("does not retry a real response truncated after streaming starts", async () => {
    const configPath = process.env.HOBBES_MODEL_CONFIG
      ?? join(homedir(), "Library", "Application Support", "Hobbes", "config.json");
    const config = await new FileModelConfigSource(configPath).load();
    const provider = new DeepSeekChatAdapter({ ...config, maxRetries: 1, maxOutputTokens: 1 });
    const empty = defineSchema("1", z.object({}).strict());
    const terminal = defineSchema("1", z.object({ answer: z.string().min(40) }).strict());
    const runtime = new AgentRuntime({ provider, tools: [], executionJournal: new MemoryExecutionJournal() });
    const handle = runtime.start({
      id: "deepseek-truncation-smoke",
      version: "1",
      input: empty,
      objective: "Call finish_truncation_smoke with an answer of at least forty characters about a synthetic rainy street.",
      instructions: [],
      context: { contributors: [], availableSources: [] },
      tools: [],
      primaryTerminal: { name: "finish_truncation_smoke", description: "Return a deliberately long answer", input: terminal },
      providerRequirements: ["native-tools"],
      activityMappingKey: "smoke",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    }, {}, { projectId: "synthetic", currentDocumentId: "synthetic", currentDocumentRevision: 1 });

    await expect(handle.result).rejects.toMatchObject({
      code: "provider-contract",
      providerUsage: expect.objectContaining({ providerRequests: 1 })
    });
  }, 120_000);
});
