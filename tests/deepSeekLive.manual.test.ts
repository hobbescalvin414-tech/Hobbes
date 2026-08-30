import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FileModelConfigSource } from "../src/main/modelConfig";
import {
  AgentRuntime,
  DeepSeekChatAdapter,
  MemoryExecutionJournal,
  defineSchema,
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
      activityMappingKey: "smoke"
    }, {}, { projectId: "synthetic", currentDocumentId: "synthetic-chapter", currentDocumentRevision: 1 }).result;

    expect(outcome.value.answer.length).toBeGreaterThan(0);
    expect(outcome.diagnostics.toolTrace).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: "inspect_synthetic_text", outcome: "ok" }),
      expect.objectContaining({ toolName: "finish_smoke", outcome: "ok" })
    ]));
    expect(outcome.diagnostics.usage.providerRequests).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(await journal.read(outcome.diagnostics.invocationId))).not.toContain(config.apiKey);
  }, 90_000);
});
