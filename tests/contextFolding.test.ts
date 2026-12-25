import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DeepSeekChatAdapter } from "../src/runtime/deepSeekProvider";
import { FakeProvider, toolCallEvents } from "../src/runtime/fakeProvider";
import { MemoryExecutionJournal } from "../src/runtime/journal";
import { AgentRuntime } from "../src/runtime/runtime";
import { defineSchema } from "../src/runtime/schema";
import type { CanonicalRequest, ProviderEvent, TaskProfile, ToolDefinition } from "../src/runtime/types";

const empty = defineSchema("1", z.strictObject({}));
const task: TaskProfile<object, object> = {
  id: "study", version: "1", input: empty, objective: "检查第三章的伏笔。", instructions: [],
  context: { contributors: ["author"], availableSources: ["manuscript"] },
  tools: [{ toolName: "read", access: ["manuscript:read"], allowedEffects: ["none"] }],
  primaryTerminal: { name: "finish", description: "结束", input: empty },
  providerRequirements: ["native-tools"], activityMappingKey: "study",
  turns: { maxToolTurns: 16, maxTerminalAttempts: 2, proseResponse: "finalize" }
};
const project = { projectId: "p", currentDocumentId: "d", currentDocumentRevision: 7 };
const read = (key: string) => toolCallEvents(key, "read", { key });
const manage = (id: string, ...operations: unknown[]) => toolCallEvents(id, "manage_context", { operations });
const fold = (...ids: string[]) => ({ op: "fold", ids, title: "水井意象调查", description: "对照井边动作和时态时展开。", summary: "水井多次出现。" });
const discard = (...ids: string[]) => ({ op: "discard", ids, title: "查重", summary: "重复段落已核对。" });
const expand = (id: string) => ({ op: "expand", id });
const evict = (id: string) => ({ op: "evict", id });
const finish = toolCallEvents("done", "finish", {});
const summarize = toolCallEvents("summary", "return_context_summary", { summary: "核对过第一章，回读请展开对应材料。" });

function parallel(...keys: string[]): ProviderEvent[] {
  return [
    { type: "response-start" },
    ...keys.flatMap((key, index) => read(key).slice(1, 5).map(event => ({ ...event, index }))),
    { type: "response-end", finishReason: "tool_calls" }
  ];
}

function setup(responses: ProviderEvent[][], contextMode: "classic" | "folding" = "folding") {
  const provider = new FakeProvider(responses);
  const executionJournal = new MemoryExecutionJournal();
  const run = vi.fn(async ({ key }: { key: string }) => ({
    text: key + "原文" + "水".repeat(1100) + "末尾𠮷",
    sourceVersions: [{ source: "document", id: key, revision: 7 }]
  }));
  const tool: ToolDefinition<{ key: string }, unknown> = {
    name: "read", version: "1", description: "读一章", access: ["manuscript:read"], effect: "none",
    authority: "observe", approval: "never", parallelSafety: "parallel-safe", idempotency: "idempotent",
    repeatability: "repeatable", evidenceAuthority: () => "manuscript",
    input: defineSchema("1", z.strictObject({ key: z.string() })), output: defineSchema("1", z.unknown()), run
  };
  const runtime = (adapter: FakeProvider | DeepSeekChatAdapter) => new AgentRuntime({
    contextMode, provider: adapter, executionJournal, tools: [tool],
    contextContributors: [{ id: "author", version: "1", async contribute() {
      return [{ kind: "request", content: "保留悬念", authority: "current-author" }];
    } }]
  });
  const requests = provider.requests;
  const history = (i: number) => JSON.stringify(requests[i].messages);
  const data = (i: number) => requests[i].messages.flatMap(m =>
    m.role === "user" ? [JSON.parse(m.content[0].text)] : []);
  const result = (i: number) => {
    const last = requests[i].messages.at(-1)!;
    if (last.role !== "tool" || last.content[0].type !== "json") throw new Error("Expected tool result");
    return last.content[0].value;
  };
  return { run, provider, requests, history, data, result, executionJournal,
    start: (profile = task, adapter: FakeProvider | DeepSeekChatAdapter = provider) => runtime(adapter).start(profile, {}, project) };
}

function simulatePressure(provider: FakeProvider, pressure: number, after = 200) {
  provider.capabilities = () => ({ ...FakeProvider.prototype.capabilities(), contextWindow: 1200, maxOutputTokens: 200 });
  provider.countTokens = async (request: CanonicalRequest) => {
    const history = JSON.stringify(request.messages);
    if (request.primaryTerminal.name === "return_context_summary") return { inputTokens: 400 };
    if (request.messages.some(m => m.role === "context-summary")) return { inputTokens: 450 };
    if (history.includes("乙原文")) return { inputTokens: history.includes("甲原文") ? pressure : after };
    return { inputTokens: 320 };
  };
}

describe("context folding", () => {
  it("sends protocol-compatible DeepSeek history across a partial parallel fold", async () => {
    const call = (index: number, id: string, name: string, args: object) =>
      ({ index, id, function: { name, arguments: JSON.stringify(args) } });
    const steps = [
      [call(0, "a", "read", { key: "甲" }), call(1, "b", "read", { key: "乙" })],
      [call(0, "fold", "manage_context", { operations: [fold("M01")] })],
      [call(0, "submit", "finish", {})]
    ];
    const sent: { role: string; tool_call_id?: string; content: string }[][] = [];
    const adapter = new DeepSeekChatAdapter({
      model: "deepseek-chat", apiKey: "synthetic", baseURL: "https://example.invalid"
    }, async (_, init) => {
      const frame = { choices: [{ delta: { tool_calls: steps[sent.length] }, finish_reason: "tool_calls" }] };
      sent.push(JSON.parse(String(init?.body)).messages);
      return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" }
      });
    });
    await setup([]).start(task, adapter).result;
    const native = sent[1].filter(m => m.role === "tool");
    expect(native.map(m => m.tool_call_id)).toEqual(["a", "b"]);
    expect(Object.keys(native[0]).sort()).toEqual(["content", "role", "tool_call_id"]);
    expect(native[0].content).toContain("[M01]");
    expect(sent[2].filter(m => m.role === "tool").map(m => m.tool_call_id)).toEqual(["fold"]);
    expect(JSON.stringify(sent[2])).not.toContain("甲原文");
    expect(JSON.stringify(sent[2])).toContain("乙原文");
  });

  it("keeps classic requests and tool-free reader tasks unchanged", async () => {
    const h = setup([read("甲"), finish], "classic");
    await h.start().result;
    expect(h.requests[0].tools.map(t => t.name)).toEqual(["read"]);
    expect(h.history(1)).not.toContain("M01");
    const reader = setup([finish]);
    await reader.start({ ...task, tools: [] }).result;
    expect(reader.requests[0].tools).toEqual([]);
  });

  it("moves complete parallel rounds, keeps later native rounds and round-trips originals without rerunning", async () => {
    const h = setup([
      parallel("甲", "乙", "丙"), read("丁"), manage("group", fold("M01", "M02")),
      manage("list", expand("F01")), manage("show", expand("M01"), expand("M03")),
      manage("hide", { op: "summarize", id: "F01", summary: "时态变化" }, evict("M01")),
      manage("again", expand("M01")), finish
    ]);
    const outcome = await h.start().result;
    expect(h.requests[0].tools.map(t => t.name)).toContain("manage_context");
    expect(h.history(1)).toContain("[M03]");
    expect(h.requests[3].messages.slice(0, 2)).toEqual(h.requests[0].messages);
    expect(h.requests[3].messages.filter(m => m.role === "tool").map(m => m.callId)).toEqual(["丁", "group"]);
    expect(h.history(3)).not.toMatch(/甲原文|乙原文/);
    expect(h.data(3)[2]).toMatchObject({ id: "M03", authority: "manuscript", sourceVersions: [{ revision: 7 }] });
    expect(h.history(3)).toContain("丙原文");
    expect(h.requests[4].messages.slice(0, -2)).toEqual(h.requests[3].messages);
    expect(h.result(4)).toMatchObject({ operations: [{ children: [{ id: "M01", level: 2, depth: 0 }, { id: "M02" }] }] });
    expect(h.history(4)).not.toContain("甲原文");
    expect(h.result(5)).toMatchObject({ operations: [
      { id: "M01", input: { key: "甲" }, callId: "甲", sourceVersions: [{ revision: 7 }] },
      { id: "M03", location: "已整理上下文" }
    ] });
    expect(h.history(5).match(/丙原文/g)).toHaveLength(1);
    expect(h.history(6)).not.toContain("甲原文");
    expect(h.data(6)[1].roots[0]).toMatchObject({ summary: "时态变化", description: fold().description });
    expect(h.history(7)).toContain("甲原文");
    expect(JSON.stringify(h.result(7))).toContain("末尾𠮷");
    expect(h.run).toHaveBeenCalledTimes(4);
    expect(outcome.diagnostics.toolTrace.every(t => t.outcome === "ok")).toBe(true);
  });

  it("computes depth by path, shares materials and closes an existing branch without renumbering", async () => {
    const h = setup([
      parallel("甲", "乙"), manage("a", { ...fold("M01", "M02"), keep: ["M02"] }),
      manage("b", fold("F01"), fold("M01")), manage("c", expand("F02")),
      manage("d", expand("F01"), expand("F03")), manage("e", { op: "fold", id: "F02" }), finish
    ]);
    await h.start().result;
    expect(h.history(2)).toContain("乙原文");
    expect(h.history(3)).not.toContain("乙原文");
    expect(h.result(4)).toMatchObject({ operations: [{ id: "F02", depth: 2, children: [
      { id: "F01", level: 2, depth: 1, description: fold().description }
    ] }] });
    expect(h.result(5)).toMatchObject({ operations: [
      { children: [{ id: "M01", level: 3 }, { id: "M02" }] }, { children: [{ id: "M01", level: 2 }] }
    ] });
    expect(h.data(6)[1].roots.map((item: { id: string }) => item.id)).toEqual(["F02", "F03"]);
    expect(h.data(6)[1].roots[0].children).toBeUndefined();
  });

  it("keeps only the discard summary, preserving parallel siblings and stable identifiers", async () => {
    const h = setup([
      parallel("甲", "乙"), manage("remove", discard("M01")), manage("missing", expand("M01")),
      manage("summary", expand("F01")), read("丙"), manage("reuse", fold("M02", "M03")),
      manage("back", expand("M02")), finish
    ]);
    const { diagnostics } = await h.start().result;
    expect(h.data(2)[1].roots).toEqual([expect.objectContaining({
      id: "F01", summaryOnly: true, summary: discard().summary, childCount: 0, depth: 0
    })]);
    expect(h.history(2)).not.toContain("甲原文");
    expect(h.history(2)).toContain("乙原文");
    expect(diagnostics.toolTrace.slice(3, 5).map(t => t.outcome)).toEqual(["rejected", "rejected"]);
    expect(h.history(5)).toContain("[M03]");
    expect(h.history(7)).toContain("乙原文");
    expect(h.history(7)).not.toContain("甲原文");
    expect(h.data(7)[1].roots[0].summary).toBe(discard().summary);
  });

  it("rejects partial deletion of a shared branch and deletes nested originals atomically", async () => {
    const h = setup([
      read("甲"), manage("build", fold("M01"), fold("F01"), fold("M01")),
      manage("shared", discard("F02")), manage("rollback", discard("F02", "F03"), expand("M01")),
      manage("check", expand("M01")), manage("all", discard("F02", "F03")),
      manage("old", expand("F01")), read("乙"), manage("new", fold("M02")), finish
    ]);
    const { diagnostics } = await h.start().result;
    expect(diagnostics.toolTrace.map(t => t.outcome)).toEqual([
      "ok", "ok", "rejected", "rejected", "ok", "ok", "rejected", "ok", "ok", "ok"
    ]);
    expect(h.history(5)).toContain("甲原文");
    expect(h.history(6)).not.toContain("甲原文");
    expect(h.data(9)[1].roots.map((r: { id: string }) => r.id)).toEqual(["F04", "F05"]);
  });

  it("allows automatic discard only for delivered materials and requires a nonempty summary", async () => {
    for (const op of [discard("M01"), discard("M02"), { ...discard("M01"), summary: " " }]) {
      const h = setup([read("甲"), read("乙"), manage("plan", op), finish]);
      simulatePressure(h.provider, 630);
      await h.start().result;
      const valid = op.ids[0] === "M01" && op.summary.trim() !== "";
      expect(h.history(3).includes("甲原文")).toBe(!valid);
      expect(h.history(3).includes(discard().summary)).toBe(valid);
      expect(h.history(3)).toContain("乙原文");
    }
  });

  it("removes stale recovery entries when discarding after emergency compaction", async () => {
    const h = setup([read("甲"), read("乙"), manage("bad", evict("M99")), summarize,
      manage("delete", discard("M01")), manage("check", expand("M01")), finish]);
    simulatePressure(h.provider, 900);
    const { diagnostics } = await h.start().result;
    expect(h.history(5)).not.toContain("甲原文");
    const previous = h.requests[5].messages.find(m => m.role === "context-summary");
    expect(JSON.parse(previous!.content[0].text).materialIndex).toEqual([]);
    expect(diagnostics.toolTrace.at(-2)?.outcome).toBe("rejected");
  });

  it("rolls back invalid batches and can restore an ungrouped evicted material", async () => {
    const h = setup([
      read("甲"), manage("bad", fold("M01"), evict("M99")), manage("bad2", { ...fold("M01"), description: " " }),
      manage("hide", evict("M01")), manage("restore", expand("M01")), manage("good", fold("M01")), finish
    ]);
    const outcome = await h.start().result;
    expect(outcome.diagnostics.toolTrace.map(t => t.outcome)).toEqual(["ok", "rejected", "rejected", "ok", "ok", "ok", "ok"]);
    expect(h.history(3)).toContain("甲原文");
    expect(h.data(4)[1].roots[0]).toMatchObject({ id: "M01", level: 1 });
    expect(h.history(5)).toContain("甲原文");
    expect(h.data(6)[1].roots[0].id).toBe("F01");
    expect(h.history(6)).not.toContain("甲原文");
  });

  it.each([500, 501, 900])("uses available input budget at %i/1000 and only folds delivered materials", async pressure => {
    const h = setup([read("甲"), read("乙"), ...(pressure > 500 ? [manage("plan", fold("M01"))] : []), finish]);
    simulatePressure(h.provider, pressure);
    const { diagnostics } = await h.start().result;
    expect(diagnostics.usage.providerRequests).toBe(pressure > 500 ? 4 : 3);
    if (pressure === 500) return;
    const plan = h.requests[2];
    expect(plan.toolChoice).toEqual({ specific: "manage_context" });
    expect(plan.messages.slice(0, -1)).toEqual(h.requests[1].messages);
    expect(h.history(2)).not.toContain("乙原文");
    expect(h.history(2).includes("九成")).toBe(pressure >= 900);
    expect(h.history(3)).toContain("乙原文");
    expect(h.history(3)).not.toContain("甲原文");
    expect(h.history(3)).toContain("F01");
    const events = await h.executionJournal.read(diagnostics.invocationId);
    expect(events.some(e => e.type === "context/folding-completed")).toBe(true);
  });

  it("rejects guessed unseen IDs and never runs ordinary tools during automatic organization", async () => {
    for (const invalid of [manage("guess", fold("M02")), read("丙")]) {
      const h = setup([read("甲"), read("乙"), invalid, finish]);
      simulatePressure(h.provider, 650);
      await h.start().result;
      expect(h.run).toHaveBeenCalledTimes(2);
      expect(h.history(3)).toContain("甲原文");
      expect(h.history(3)).toContain("乙原文");
      expect(h.history(3)).not.toContain("context-directory");
    }
  });

  it("falls back to semantic compression at 90% on a failed fold and keeps original IDs readable", async () => {
    const h = setup([read("甲"), read("乙"), manage("bad", evict("M99")), summarize, manage("show", expand("M01")), finish]);
    simulatePressure(h.provider, 900);
    await h.start().result;
    expect(h.requests[3].primaryTerminal.name).toBe("return_context_summary");
    expect(h.history(3)).not.toContain("乙原文");
    expect(h.history(4)).toContain("乙原文");
    expect(JSON.stringify(h.result(5))).toContain("甲原文");
    expect(h.run).toHaveBeenCalledTimes(2);
  });

  it("summarizes retained parallel siblings if folding succeeds but leaves more than 90% in use", async () => {
    const h = setup([parallel("甲", "丙"), read("乙"), manage("plan", fold("M01")), summarize,
      manage("show", expand("M02")), finish]);
    simulatePressure(h.provider, 980, 910);
    await h.start().result;
    expect(h.requests[3].primaryTerminal.name).toBe("return_context_summary");
    expect(h.history(3)).toContain("丙原文");
    expect(h.history(3)).not.toMatch(/甲原文|乙原文|保留悬念/);
    const summary = h.requests[4].messages.find(m => m.role === "context-summary");
    expect(JSON.parse(summary!.content[0].text)).toMatchObject({
      materialIndex: [{ id: "M02", tool: "read" }], sourceVersions: [{ id: "丙", revision: 7 }]
    });
    expect(h.history(4)).toContain("F01");
    expect(h.history(4)).toContain("乙原文");
    expect(h.history(4)).toContain("保留悬念");
    expect(JSON.stringify(h.result(5))).toContain("丙原文");
    expect(h.run).toHaveBeenCalledTimes(3);
  });

  it("keeps a reversible index when both model attempts fail above physical capacity", async () => {
    const h = setup([read("甲"), read("乙"), manage("bad", evict("M99")), read("invalid-summary"), finish]);
    simulatePressure(h.provider, 1150);
    const { diagnostics } = await h.start().result;
    expect(h.requests).toHaveLength(5);
    expect(h.data(4)[1].roots[0]).toMatchObject({ id: "M01", tool: "read" });
    expect(h.history(4)).not.toContain("甲原文");
    expect(h.history(4)).toContain("乙原文");
    expect(h.run).toHaveBeenCalledTimes(2);
    expect((await h.executionJournal.read(diagnostics.invocationId)).some(e => e.type === "context/parked")).toBe(true);
  });

  it("preserves cancellation during an automatic fold", async () => {
    const h = setup([read("甲"), read("乙"), [
      { type: "response-start" }, { type: "transport-error", error: { code: "cancelled", message: "取消", retryable: false } }
    ]]);
    simulatePressure(h.provider, 620);
    await expect(h.start().result).rejects.toMatchObject({ code: "cancelled" });
    expect(h.requests).toHaveLength(3);
  });

  it("never parks or truncates an oversized result before delivery", async () => {
    const h = setup([read("甲")]);
    h.provider.capabilities = () => ({ ...FakeProvider.prototype.capabilities(), contextWindow: 1200, maxOutputTokens: 200 });
    h.provider.countTokens = async request => ({ inputTokens: request.messages.some(m => m.role === "tool") ? 1100 : 200 });
    await expect(h.start().result).rejects.toMatchObject({ code: "context-exhausted" });
    expect(h.requests).toHaveLength(1);
  });
});
