import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FakeProvider, toolCallEvents } from "../src/runtime/fakeProvider";
import { MemoryExecutionJournal } from "../src/runtime/journal";
import { MemoryEvidence } from "../src/runtime/memoryEvidence";
import { createProjectReadTools } from "../src/runtime/projectContext/readTools";
import { AgentRuntime } from "../src/runtime/runtime";
import { createModelProvider } from "../src/runtime/providers";
import { createCostAccumulator, createUsageAccumulator } from "../src/runtime/usage";
import { defineSchema } from "../src/runtime/schema";
import type { ProviderEvent, TaskProfile } from "../src/runtime/types";
import { SqliteStore } from "../src/storage/SqliteStore";

const empty = defineSchema("1", z.strictObject({}));
const task: TaskProfile<object, object> = {
  id: "passages", version: "1", input: empty, objective: "读章节", instructions: [],
  context: { contributors: [], availableSources: ["manuscript"] },
  tools: ["read_manuscript_range", "read_chapter", "search_manuscript"].map(toolName =>
    ({ toolName, access: ["manuscript:read"], allowedEffects: ["none"] })),
  primaryTerminal: { name: "finish", description: "结束", input: empty },
  providerRequirements: ["native-tools"], activityMappingKey: "passages",
  turns: { maxToolTurns: 18, maxTerminalAttempts: 2, proseResponse: "finalize" }
};

const line = (n: number) => "渡口" + n + "号船" + (n === 13 ? "再也见不到她" : "") + "天光亮了。".repeat(80);
const content = { schemaVersion: 1 as const, value: { type: "doc",
  content: Array.from({ length: 20 }, (_, i) => ({ type: "paragraph", content: [{
    type: "text", text: line(i + 1), marks: i === 13 ? [{ type: "strike" }] : []
  }] })) } };
const store = new SqliteStore(":memory:");
const snapshot = store.createProject({ template: "chapters", projectTitle: "渡口",
  documents: ["甲", "乙"].map(title => ({ title, content })) });
store.close();
const [a, b] = snapshot.documents;
const project = { projectId: a.projectId, currentDocumentId: a.id, currentDocumentRevision: a.revision, snapshot };
const read = (id: string, startParagraph = 10, endParagraph = 15, documentId = a.id) =>
  toolCallEvents(id, "read_manuscript_range", { documentId, startParagraph, endParagraph });
const manage = (id: string, ...operations: unknown[]) => toolCallEvents(id, "manage_context", { operations });
const folders = (keep: boolean) => manage("group", ...["离别", "时态", "暗示"].map(title => ({
  op: "fold", title, ids: ["M01"], description: "渡口的动作", summary: "写离开", keep: keep ? ["M01"] : []
})));
const finish = toolCallEvents("done", "finish", {});

function session(responses: ProviderEvent[][], contextMode: "classic" | "folding" = "folding") {
  const provider = new FakeProvider([...responses, finish]);
  const runtime = new AgentRuntime({ contextMode, provider, executionJournal: new MemoryExecutionJournal(),
    tools: createProjectReadTools({ read: () => snapshot }), contextContributors: [] });
  const requests = provider.requests;
  function result(id: string, index = -1) {
    const message = requests.at(index)!.messages.find(m => m.role === "tool" && m.callId === id);
    if (message?.role !== "tool" || message.status !== "ok") throw new Error("Missing tool result " + id);
    return JSON.stringify(message.content);
  }
  return { provider, requests, result, run: () => runtime.start(task, {}, project).result };
}

describe("reusing numbered paragraphs in actual working requests", () => {
  it("uses related terms for a folder lead even when literal search has no hit",async()=>{
    const search = (id:string,doc:string)=>toolCallEvents(id,"search_manuscript",{
      query:"再也无法相见",relatedTerms:["离别"],documentIds:[doc]
    });
    const h=session([read("a"),folders(false),search("missing",a.id),search("other",b.id)]);
    await h.run();
    expect(h.result("missing")).toContain("目录提及相关词");
    expect(h.result("missing")).not.toContain("时态");
    expect(h.result("other")).not.toContain("relatedFolders");
  });
  it("suggests only relevant folders without replacing the search result or making hits citable", async () => {
    const search = (id: string, doc: string) => toolCallEvents(id, "search_manuscript", {
      query: "再也见不到她", documentIds: [doc], contextBeforeChars: 0, contextAfterChars: 0
    });
    const h = session([read("a"), folders(false), search("hit", a.id), search("other", b.id)]);
    await h.run();
    expect(h.result("hit")).toContain("再也见不到她");
    expect(h.result("hit")).toContain("离别");
    expect(h.result("hit")).toContain("命中位置");
    expect(h.result("other")).not.toContain("relatedFolders");
    const evidence = new MemoryEvidence(snapshot);
    h.requests.forEach(r => evidence.observe(r.messages));
    expect(() => evidence.resolve({ kind: "paragraph", documentId: b.id, paragraph: 13 })).toThrow();
  });

  it.each([false, true])("restores quoted paragraphs after compression, over budget %s", async overflow => {
    const h = session([read("a"), read("b", 13, 18), manage("bad", { op: "evict", id: "M99" }),
      toolCallEvents("summary", "return_context_summary", { summary: "已读渡口。" })]);
    h.provider.capabilities = () => ({ ...FakeProvider.prototype.capabilities(), contextWindow: 1200, maxOutputTokens: 200 });
    h.provider.countTokens = async request => {
      const last = request.messages.at(-1);
      const compressed = request.messages.some(m => m.role === "context-summary");
      if (last?.role !== "tool" || last.callId !== "b") return { inputTokens: 300 };
      if (!compressed) return { inputTokens: 920 };
      return { inputTokens: overflow && JSON.stringify(last).includes(line(13)) ? 1100 : 450 };
    };
    if (overflow) {
      await expect(h.run()).rejects.toMatchObject({ code: "context-exhausted" });
      expect(h.requests).toHaveLength(4);
    } else {
      await h.run();
      expect(h.result("b")).not.toContain("↪");
      expect(h.result("b")).toContain(line(13));
    }
    expect(h.requests[3].primaryTerminal.name).toBe("return_context_summary");
    expect(JSON.stringify(h.requests[3])).not.toContain(line(18));
  });

  it.each([true, false])("uses all paths and only elides visible parts (visible %s)", async keep => {
    const h = session([read("a"), folders(keep), read("b", 13, 18)]);
    await h.run();
    const output = h.result("b");
    const plain = session([read("original", 13, 18)], "classic");
    await plain.run();
    const text = (result: string) => JSON.parse(result).at(-1).value.items[0].text as string;
    const restored = text(output).replace(/〔第 (\d+) 段〕↪M01/g, (_, n) =>
      text(h.result("a", 1)).split("\n").find(part => part.startsWith("〔第 " + n + " 段〕"))!);
    expect(restored).toBe(text(plain.result("original")));
    expect(output).toContain("M01");
    for (const id of ["F01", "F02", "F03"]) expect(output).toContain(id);
    for (let n = 13; n <= 18; n++) {
      expect(output.includes(line(n))).toBe(!keep || n > 15);
      expect(output).toContain("〔第 " + n + " 段〕");
    }
    if (!keep) expect(output).toContain("<del>" + line(14) + "</del>");
    const evidence = new MemoryEvidence(snapshot);
    h.requests.forEach(r => evidence.observe(r.messages));
    const resolve = (paragraph: number) => evidence.resolve({ kind: "paragraph", documentId: a.id, paragraph });
    expect(resolve(14)).toMatchObject({ revision: a.revision });
    expect(resolve(18)).toMatchObject({ revision: a.revision });
    expect(() => resolve(19)).toThrow();
  });

  it("checks both version and exact text with a live reader", async () => {
    const current = structuredClone(snapshot);
    const provider = new FakeProvider([read("a", 10, 15, b.id), read("b", 10, 15, b.id), read("c", 10, 15, b.id), finish]);
    const runtime = new AgentRuntime({ contextMode: "folding", provider, executionJournal: new MemoryExecutionJournal(),
      tools: createProjectReadTools({ read: () => current }), contextContributors: [] });
    await runtime.start({ ...task, onDelivered() {
      if (provider.requests.length === 2) current.documents[1].revision++;
      if (provider.requests.length === 3) current.documents[1].content = {
        schemaVersion: 1, value: JSON.parse(JSON.stringify(content.value).replace("渡口13号船", "码头13号船"))
      };
    } }, {}, { ...project, snapshot: undefined }).result;
    expect(JSON.stringify(provider.requests[2].messages.at(-1))).toContain(line(13));
    const last = JSON.stringify(provider.requests[3].messages.at(-1));
    expect(last).toContain("码头13号船");
    expect(last).toContain("↪M02");
  });

  it("restores the exact text after evict, discard and a chapter switch", async () => {
    const h = session([read("a"), read("b", 13, 18), manage("hide", { op: "evict", id: "M01" }),
      manage("forget", { op: "discard", ids: ["M01", "M02"], title: "渡口", summary: "已核对" }),
      read("c", 13, 18), read("d", 13, 18, b.id), read("e", 13, 18, "outside")]);
    await h.run();
    expect(h.result("b", 2)).toContain("↪M01");
    expect(h.result("b", 3)).toContain(line(13));
    expect(h.result("c")).toContain("[M03]");
    expect(h.result("c")).not.toContain("M01");
    expect(h.result("d")).toContain(line(13));
    expect(h.requests.at(-1)!.messages.at(-1)).toMatchObject({ role: "tool", status: "rejected" });
  });

  it("preserves parallel tool results until delivered and never reuses across tasks or classic requests", async () => {
    const parallel: ProviderEvent[] = [{ type: "response-start" },
      ...[read("a"), read("b", 13, 18)].flatMap((events,index) => events.slice(1,5).map(event => ({ ...event, index }))),
      { type: "response-end", finishReason: "tool_calls" }];
    const h = session([parallel, read("c", 13, 18)]);
    await h.run();
    expect(h.result("b", 1)).toContain(line(13));
    expect(h.result("b")).toEqual(h.result("b", 1));
    expect(h.result("c")).not.toContain(line(13));
    const classic = session([read("a"), read("b", 13, 18)], "classic");
    await classic.run();
    expect(classic.result("b")).toContain(line(13));
    expect(classic.result("b")).not.toContain("↪");
  });
});

// Explicit opt-in only. Replay the same synthetic request twice in reverse order
// to expose cache effects. No local config discovery, provider content or keys in logs.
if (process.env.HOBBES_CONTEXT_BENCHMARK_KEY) {
  it("compares real usage with and without paragraph references", { timeout: 180000 }, async () => {
    const provider = createModelProvider({ provider: "qwen", model: "qwen3.7-plus",
      apiKey: process.env.HOBBES_CONTEXT_BENCHMARK_KEY!, baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1" });
    const h = session([read("first"), folders(true), read("overlap", 13, 18)]);
    const plain = session([read("original", 13, 18)], "classic");
    await h.run();
    await plain.run();
    const original = plain.requests.at(-1)!.messages.at(-1)!;
    const request = h.requests.at(-1)!;
    const last = request.messages.at(-1)!;
    if (original.role !== "tool" || last.role !== "tool") throw new Error("Missing sample");
    for (const reuse of [false, true, true, false]) {
      const messages = [...request.messages.slice(0, -1), reuse ? last :
        { ...last, content: [last.content[0], ...original.content] },
        { role: "user" as const, id: "finish-now", content: [{ type: "text" as const,
          text: "第13段至第18段已经读完。直接调用 finish 结束，不再读取。" }] }];
      const usage = createUsageAccumulator();
      const cost = createCostAccumulator();
      const start = performance.now();
      let finished = false;
      for await (const event of provider.stream({ ...request, messages, model: provider.model, maxOutputTokens: 1024 }, {
        invocationId: request.invocationId, requestId: request.requestId, attempt: 1, signal: AbortSignal.timeout(40000),
        resolvedCapabilities: provider.capabilities(provider.model), usage, cost
      })) {
        if (event.type === "usage") usage.addUsage(event.usage);
        if (event.type === "transport-error") throw new Error(event.error.code);
        if (event.type === "tool-call-start" && event.toolName === "finish") finished = true;
      }
      console.info({ reuse, finished, elapsedMs: Math.round(performance.now() - start), ...usage.snapshot(), usd: cost.snapshotUsd() });
      expect(usage.reported).toBe(true);
    }
  });
}
