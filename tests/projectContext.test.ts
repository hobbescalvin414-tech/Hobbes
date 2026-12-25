import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Annotation } from "../src/domain/annotation";
import type { Document, DocumentContent } from "../src/domain/document";
import type { ProjectData } from "../src/domain/project";
import {
  AgentRuntime,
  FakeProvider,
  MemoryExecutionJournal,
  PROJECT_CONTEXT_CONTRIBUTOR_IDS,
  createProjectContextContributors,
  createProjectReadTools,
  defineSchema,
  toolCallEvents,
  type ContextPage,
  type ProjectContext,
  type ProjectContextReader,
  type RuntimeActivityEvent,
  type TaskProfile,
  type ToolContext,
  type ToolDefinition
} from "../src/runtime";
import { z } from "zod";

function content(...paragraphs: string[]): DocumentContent {
  return {
    schemaVersion: 1,
    value: {
      type: "doc",
      content: paragraphs.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] }))
    }
  };
}

function document(id: string, title: string, order: number, text: string, revision = 1, projectId = "project-a"): Document {
  return {
    id,
    projectId,
    kind: "chapter",
    title,
    order,
    content: content(text),
    revision,
    updatedAt: "2026-08-30T00:00:00.000Z"
  };
}

function annotation(id: string, documentId: string, kind: Annotation["kind"], text: string): Annotation {
  return {
    id,
    projectId: "project-a",
    documentId,
    kind,
    text,
    anchor: { documentId, revision: 7, from: 1, to: 3, quote: "湖面" },
    createdAt: "2026-08-30T00:00:00.000Z"
  };
}

function fixture(): ProjectData {
  return {
    project: {
      id: "project-a",
      title: "湖",
      manuscriptMode: "chapters",
      structureRevision: 1,
      createdAt: "2026-08-30T00:00:00.000Z",
      updatedAt: "2026-08-30T00:00:00.000Z"
    },
    storyInfo: {
      projectId: "project-a",
      title: "",
      description: "",
      revision: 1,
      updatedAt: "2026-08-30T00:00:00.000Z"
    },
    documents: [
      document("chapter-2", "第二章", 2, "自行车铃响了。泥水漫过鞋面。", 3),
      document("chapter-1", "第一章", 1, "夏天仿佛永远不会结束。湖面很亮。", 7),
      document("foreign", "别的项目", 0, "不应泄露", 1, "project-b")
    ],
    annotations: [
      annotation("note-1", "chapter-1", "author-note", "水的意象要保持暧昧"),
      annotation("intent-1", "chapter-1", "author-intent", "结尾前不揭示死亡"),
      annotation("note-2", "chapter-2", "author-note", "铃声连接两个时间层"),
      { ...annotation("foreign-note", "foreign", "author-note", "不应泄露的批注"), projectId: "project-b" }
    ],
    memory: {
      generation: 1,
      files: [{
        path: "MEMORY.md",
        content: "# Project Memory\n",
        byteLength: 17,
        revision: 1,
        createdAt: "2026-08-30T00:00:00.000Z",
        updatedAt: "2026-08-30T00:00:00.000Z"
      }]
    }
  };
}

class MutableReader implements ProjectContextReader {
  constructor(public data: ProjectData) {}

  read(projectId: string): ProjectData {
    if (projectId !== this.data.project.id) throw new Error("Project not found");
    return structuredClone(this.data);
  }
}

const project: ProjectContext = {
  projectId: "project-a",
  currentDocumentId: "chapter-1",
  currentDocumentRevision: 7
};

function context(projectContext = project): ToolContext {
  return {
    invocationId: "invocation",
    requestId: "request",
    signal: new AbortController().signal,
    deadline: Date.now() + 10_000,
    project: projectContext
  };
}

function tool(reader: ProjectContextReader, name: string): ToolDefinition<unknown, unknown> {
  const found = createProjectReadTools(reader).find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing tool ${name}`);
  return found;
}

async function runPage(reader: ProjectContextReader, name: string, input: unknown): Promise<ContextPage> {
  return await tool(reader, name).run(input, context()) as ContextPage;
}

describe("project context contributors", () => {
  it("assembles focus, nearby text, author input, annotations, and StoryInfo in declared order", async () => {
    const reader = new MutableReader(fixture());
    const contributors = createProjectContextContributors(reader);
    const ids = contributors.map((item) => item.id);
    expect(ids).toEqual([
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus,
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby,
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.authorInput,
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations,
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.storyInfo,
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.cruiseChanges
    ]);

    const input = {
      selectedText: "湖面很亮",
      nearbyText: "夏天仿佛永远不会结束。湖面很亮。",
      difficulty: "怎样控制揭示时机？",
      authorAnswer: "结尾再说明。"
    };
    const results = await Promise.all(contributors.map((item) => item.contribute(input, project)));

    expect(results[0]).toEqual([expect.objectContaining({
      kind: "focus-manuscript",
      authority: "manuscript",
      content: expect.objectContaining({ text: "湖面很亮", documentId: "chapter-1" }),
      sourceVersions: [{ source: "manuscript", id: "chapter-1", revision: 7 }]
    })]);
    expect(results[1]).toEqual([expect.objectContaining({
      kind: "nearby-manuscript",
      content: expect.objectContaining({ text: input.nearbyText })
    })]);
    expect(results[2]).toEqual([{
      kind: "current-author-input",
      authority: "current-author",
      content: { difficulty: input.difficulty, authorAnswer: input.authorAnswer }
    }]);
    expect(results[3][0]).toMatchObject({
      kind: "author-annotations",
      authority: "author-annotation",
      content: [
        expect.objectContaining({ id: "note-1", kind: "author-note" }),
        expect.objectContaining({ id: "intent-1", kind: "author-intent" })
      ],
      sourceVersions: expect.arrayContaining([
        { source: "manuscript", id: "chapter-1", revision: 7 },
        expect.objectContaining({ source: "author-annotations", id: "project-a" })
      ])
    });
    expect(results[4]).toEqual([]);
    expect(JSON.stringify(results)).not.toContain("不应泄露");
  });

  it("puts selected and nearby manuscript into the first Provider request and records source versions", async () => {
    const reader = new MutableReader(fixture());
    const provider = new FakeProvider([
      toolCallEvents("terminal", "finish_context_test", { answer: "done" })
    ]);
    const task: TaskProfile<Record<string, string>, { answer: string }> = {
      id: "context-test",
      version: "1",
      input: defineSchema("1", z.object({
        selectedText: z.string(),
        nearbyText: z.string(),
        difficulty: z.string()
      }).strict()),
      objective: "Use the preloaded manuscript context.",
      instructions: [],
      context: {
        contributors: [
          PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus,
          PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby,
          PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations
        ],
        availableSources: []
      },
      tools: [],
      primaryTerminal: {
        name: "finish_context_test",
        description: "Finish",
        input: defineSchema("1", z.object({ answer: z.string() }).strict())
      },
      providerRequirements: ["native-tools"],
      activityMappingKey: "context-test",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    };
    const events: RuntimeActivityEvent[] = [];
    let id = 0;
    const runtime = new AgentRuntime({
      provider,
      tools: [],
      contextContributors: createProjectContextContributors(reader),
      executionJournal: new MemoryExecutionJournal(),
      ids: { next: () => `id-${++id}` }
    });
    const handle = runtime.start(task, {
      selectedText: "湖面很亮",
      nearbyText: "夏天仿佛永远不会结束。湖面很亮。",
      difficulty: "怎样控制揭示时机？"
    }, project);
    handle.subscribe((event) => events.push(event));

    const outcome = await handle.result;
    const requestText = provider.requests[0].messages.flatMap((message) => {
      if (message.role === "tool") return [];
      return message.content.flatMap((block) => block.type === "text" ? [block.text] : []);
    }).join("\n");

    expect(requestText).toContain("湖面很亮");
    expect(requestText).toContain("夏天仿佛永远不会结束");
    expect(requestText).not.toContain("Project Memory");
    expect(requestText).not.toContain("怎样控制揭示时机？");
    expect(outcome.diagnostics.sourceVersions).toEqual(expect.arrayContaining([
      { source: "manuscript", id: "chapter-1", revision: 7 }
    ]));
    expect(events.filter((event) => event.type === "context/preparing")).toHaveLength(3);
  });

  it("uses the expanded chapter window without truncating short adjacent chapters", async () => {
    const data = fixture();
    data.documents = [
      document("previous", "Previous", 0, "前".repeat(20_000), 1),
      document("chapter-1", "Active", 1, `${"中".repeat(30_000)}目标${"中".repeat(30_000)}`, 7),
      document("next", "Next", 2, "后".repeat(20_000), 1)
    ];
    const nearby = createProjectContextContributors(new MutableReader(data)).find((item) => item.id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby)!;
    const result = await nearby.contribute({ selectedText: "目标", anchor: { documentId: "chapter-1", revision: 7, from: 30_001, to: 30_003, quote: "目标" } }, project);
    const fragments = (result[0].content as { fragments: Array<{ text: string }> }).fragments;

    expect(fragments.map((fragment) => [...fragment.text].length)).toEqual([20_000, 60_002, 20_000]);
  });

  it("redistributes unused active capacity evenly to adjacent chapters", async () => {
    const data = fixture();
    data.documents = [
      document("previous", "Previous", 0, "前".repeat(30_000), 1),
      document("chapter-1", "Active", 1, `${"中".repeat(4_999)}目标${"中".repeat(4_999)}`, 7),
      document("next", "Next", 2, "后".repeat(30_000), 1)
    ];
    const nearby = createProjectContextContributors(new MutableReader(data)).find((item) => item.id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby)!;
    const result = await nearby.contribute({ selectedText: "目标", anchor: { documentId: "chapter-1", revision: 7, from: 5_000, to: 5_002, quote: "目标" } }, project);
    const fragments = (result[0].content as { fragments: Array<{ text: string }> }).fragments;

    expect(fragments.map((fragment) => [...fragment.text].length)).toEqual([30_000, 10_000, 30_000]);
  });

  it("redistributes to one neighbor and reports code-point ranges for non-BMP text", async () => {
    const data = fixture();
    data.documents = [
      document("chapter-1", "Active", 0, `🌊${"中".repeat(9_997)}目标`, 7),
      document("next", "Next", 1, "🌊".repeat(50_000), 1)
    ];
    const nearby = createProjectContextContributors(new MutableReader(data)).find((item) => item.id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby)!;
    const result = await nearby.contribute({ selectedText: "目标", anchor: { documentId: "chapter-1", revision: 7, from: 10_000, to: 10_002, quote: "目标" } }, project);
    const fragments = (result[0].content as { fragments: Array<{ text: string; includedStart: number; includedEnd: number; complete: boolean }> }).fragments;

    expect(fragments.map((fragment) => [...fragment.text].length)).toEqual([10_000, 50_000]);
    expect(fragments[0]).toMatchObject({ includedStart: 0, includedEnd: 10_000, complete: true });
    expect(fragments[1]).toMatchObject({ includedStart: 0, includedEnd: 50_000, complete: true });
  });

  it("uses the Provider tokenizer to reduce the first manuscript request before sending", async () => {
    const data = fixture();
    data.documents = [document("chapter-1", "Active", 0, `${"中".repeat(5_000)}目标${"中".repeat(5_000)}`, 7)];
    const reader = new MutableReader(data);
    const provider = new FakeProvider([toolCallEvents("terminal", "finish_context_test", { answer: "done" })]);
    provider.capabilities = () => ({ ...FakeProvider.prototype.capabilities(), contextWindow: 2_000, maxOutputTokens: 200 });
    provider.countTokens = async (request) => ({ inputTokens: JSON.stringify(request.messages).length });
    const runtime = new AgentRuntime({ provider, tools: [], contextContributors: createProjectContextContributors(reader), executionJournal: new MemoryExecutionJournal() });
    const task: TaskProfile<Record<string, unknown>, { answer: string }> = {
      id: "admission", version: "1", input: defineSchema("1", z.object({ selectedText: z.string(), anchor: z.unknown() }).strict()),
      objective: "fit", instructions: [], context: { contributors: [PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby], availableSources: [] }, tools: [],
      primaryTerminal: { name: "finish_context_test", description: "finish", input: defineSchema("1", z.object({ answer: z.string() }).strict()) },
      providerRequirements: ["native-tools"], activityMappingKey: "test",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    };
    await runtime.start(task, { selectedText: "目标", anchor: { documentId: "chapter-1", revision: 7, from: 5_001 } }, project).result;

    expect(JSON.stringify(provider.requests[0].messages).length).toBeLessThanOrEqual(1_800);
    expect(JSON.stringify(provider.requests[0].messages)).toContain("目标");
  });

  it("preserves the exact selected and nearby manuscript text", async () => {
    const contributors = createProjectContextContributors(new MutableReader(fixture()));
    const selectedText = "  湖面很亮。\n";
    const nearbyText = "\n夏天仿佛永远不会结束。\n  湖面很亮。\n";
    const focus = await contributors[0].contribute({ selectedText, nearbyText }, project);
    const nearby = await contributors[1].contribute({ selectedText, nearbyText }, project);

    expect(focus[0]).toMatchObject({ content: { text: selectedText } });
    expect(nearby[0]).toMatchObject({ content: { text: nearbyText } });
  });

  it("centers the bounded nearby window on the validated selection position", async () => {
    const data = fixture();
    const text = `开头目标${"甲".repeat(300_000)}后段目标${"乙".repeat(300_000)}`;
    data.documents[1].content = content(text);
    const contributors = createProjectContextContributors(new MutableReader(data));
    const secondOccurrence = text.lastIndexOf("目标");

    const nearby = await contributors[1].contribute({
      selectedText: "目标",
      selectionStart: secondOccurrence,
      documentId: "chapter-1",
      documentRevision: 7
    }, project, { providerContextWindow: 100, reservedOutputTokens: 20 });

    const nearbyText = (nearby[0].content as { fragments: Array<{ documentId: string; text: string }> }).fragments
      .find((fragment) => fragment.documentId === "chapter-1")!.text;
    expect(nearbyText).toContain("后段目标");
    expect(nearbyText).not.toContain("开头目标");
    expect([...nearbyText].length).toBe(195_000);
  });

  it("maps a ProseMirror anchor to the matching repeated selection", async () => {
    const data = fixture();
    const text = `开头目标${"甲".repeat(300_000)}后段目标${"乙".repeat(300_000)}`;
    data.documents[1].content = content(text);
    const contributors = createProjectContextContributors(new MutableReader(data));
    const secondOccurrence = text.lastIndexOf("目标");

    const nearby = await contributors[1].contribute({
      selectedText: "目标",
      anchor: { documentId: "chapter-1", revision: 7, from: secondOccurrence + 1 }
    }, project, { providerContextWindow: 100, reservedOutputTokens: 20 });

    const nearbyText = (nearby[0].content as { fragments: Array<{ documentId: string; text: string }> }).fragments
      .find((fragment) => fragment.documentId === "chapter-1")!.text;
    expect(nearbyText).toContain("后段目标");
    expect(nearbyText).not.toContain("开头目标");
  });

  it("keeps the first character when the adaptive nearby window starts at zero", async () => {
    const data = fixture();
    const text = `首字${"甲".repeat(10)}目标${"乙".repeat(200)}`;
    data.documents[1].content = content(text);
    const contributors = createProjectContextContributors(new MutableReader(data));
    const nearby = await contributors[1].contribute({
      selectedText: "目标",
      selectionStart: text.indexOf("目标")
    }, project, { providerContextWindow: 100, reservedOutputTokens: 20 });

    const nearbyText = (nearby[0].content as { fragments: Array<{ text: string }> }).fragments[0].text;
    expect(nearbyText.startsWith("首字")).toBe(true);
  });

  it("changes the annotation source version when the annotation snapshot changes", async () => {
    const reader = new MutableReader(fixture());
    const contributor = createProjectContextContributors(reader)[3];
    const before = await contributor.contribute({}, project);
    reader.data.annotations.push(annotation("new-note", "chapter-1", "author-note", "新的作者批注"));
    const after = await contributor.contribute({}, project);

    const version = (items: readonly { sourceVersions?: readonly { source: string; revision: number }[] }[]) =>
      items[0].sourceVersions?.find((item) => item.source === "author-annotations")?.revision;
    expect(version(after)).not.toBe(version(before));
  });
});

describe("project read tools", () => {
  it("marks revisions in Hobbes excerpts without shifting source coordinates", async () => {
    const data = fixture();
    data.documents[1].content.value = { type: "doc", content: [{ type: "paragraph", content: [
      { type: "text", text: "🌊没有。他" },
      { type: "text", text: "没", marks: [{ type: "strike" }] },
      { type: "text", text: "有", marks: [{ type: "bold" }, { type: "strike" }] },
      { type: "text", text: "回头。" }
    ] }] };
    const anchor = { documentId: "chapter-1", revision: 7, from: 7, to: 9, quote: "没有" };
    data.annotations[0].anchor = anchor;
    const reader = new MutableReader(data);
    const [focus, nearby] = createProjectContextContributors(reader);
    const input = { selectedText: anchor.quote, anchor };
    const marked = "🌊没有。他<del>没有</del>回头。";
    expect((await focus.contribute(input, project))[0].content).toMatchObject({ text: "<del>没有</del>" });
    expect(JSON.stringify(await nearby.contribute(input, project))).toContain(marked);
    const chapter = await runPage(reader, "read_chapter", { documentId: anchor.documentId });
    expect(chapter.items[0]).toMatchObject({ text: "〔第 1 段〕" + marked, endChar: 10 });
    const search = await runPage(reader, "search_manuscript", { query: "有回", contextBeforeChars: 0, contextAfterChars: 0 });
    expect(search.items[0]).toMatchObject({ matchStart: 6, excerpt: "<del>有</del>回" });
    const notes = await runPage(reader, "read_annotations", {});
    expect(notes.items[0]).toMatchObject({ anchor: { quote: "<del>没有</del>" } });
    expect(anchor.quote).toBe("没有");
  });

  it("reads a whole chapter without splitting emoji and numbers natural paragraphs", async () => {
    const data = fixture();
    data.documents = [document("chapter-1", "", 0, "🌊甲", 7)];
    const first = await runPage(new MutableReader(data), "read_chapter", { documentId: "chapter-1" });
    expect(first.items[0]).toMatchObject({ text: "〔第 1 段〕🌊甲", startChar: 0, endChar: 2, textFormat: "paragraph-numbered", paragraphCount: 1 });
    expect(first.nextCursor).toBeUndefined();
  });

  it("reads StoryInfo as a separate author-owned versioned source", async () => {
    const data = fixture();
    data.storyInfo = { ...data.storyInfo, title: "湖", description: "结尾前不揭示死亡", revision: 3 };
    const result = await runPage(new MutableReader(data), "read_story_info", {});

    expect(result).toMatchObject({
      items: [{ title: "湖", description: "结尾前不揭示死亡" }],
      sourceVersions: [{ source: "story-info", id: "project-a", revision: 3 }]
    });
  });

  it("reports manuscript statistics in chapter order without exposing another project", async () => {
    const page = await runPage(new MutableReader(fixture()), "get_manuscript_stats", {});
    expect(page.complete).toBe(true);
    expect(page.truncated).toBe(false);
    expect(page.items).toEqual([
      expect.objectContaining({
        scope: "project",
        projectId: "project-a",
        chapterCount: 2,
        characterCount: 30,
        annotationCount: 3,
        annotationCounts: { authorNote: 2, authorIntent: 1 }
      }),
      expect.objectContaining({
        scope: "chapter",
        documentId: "chapter-1",
        order: 1,
        revision: 7,
        characterCount: 16,
        annotationCount: 2,
        annotationCounts: { authorNote: 1, authorIntent: 1 }
      }),
      expect.objectContaining({
        scope: "chapter",
        documentId: "chapter-2",
        order: 2,
        revision: 3,
        annotationCount: 1,
        annotationCounts: { authorNote: 1, authorIntent: 0 }
      })
    ]);
    expect(page.items).not.toEqual(expect.arrayContaining([expect.objectContaining({ documentId: "foreign" })]));
    expect(page.sourceVersions).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "author-annotations", id: "project-a" })
    ]));
  });

  it("reads a long full manuscript in one call and restarts paragraph numbers per chapter", async () => {
    const data = fixture();
    data.documents = [
      document("chapter-1", "第一章", 1, "湖".repeat(60_000), 7),
      document("chapter-2", "第二章", 2, "铃".repeat(70_000), 3)
    ];
    const read = tool(new MutableReader(data), "read_full_manuscript");
    const result = await read.run({}, context()) as ContextPage;
    expect(result).toMatchObject({ complete: true, truncated: false });
    expect(result.nextCursor).toBeUndefined();
    expect(result.items).toMatchObject([
      { text: "〔第 1 段〕" + "湖".repeat(60_000), chapterNumber: 1, chapterCount: 2, startParagraph: 1 },
      { text: "〔第 1 段〕" + "铃".repeat(70_000), chapterNumber: 2, chapterCount: 2, startParagraph: 1 }
    ]);
    expect(() => read.input.parse({ targetChars: 1 })).toThrow();
    expect(() => read.input.parse({ cursor: "old" })).toThrow();
  });

  it("sends one numbered copy of the manuscript while retaining headings, empty lines and hard breaks", async () => {
    const data = fixture();
    data.documents[1].content = { schemaVersion: 1, value: { type: "doc", content: [
      { type: "heading", content: [{ type: "text", text: "小标题" }] },
      { type: "paragraph" },
      { type: "paragraph", content: [{ type: "text", text: "  第一段" }, { type: "hardBreak" }, { type: "text", text: "段内换行 " }] },
      { type: "paragraph", content: [{ type: "text", text: "第二段" }] }
    ] } };
    const result = await runPage(new MutableReader(data), "read_chapter", { documentId: "chapter-1" });
    expect(result.items[0]).toMatchObject({
      text: "小标题\n\n〔第 1 段〕  第一段\n段内换行 \n〔第 2 段〕第二段",
      paragraphCount: 2,
      textFormat: "paragraph-numbered"
    });
    expect(result.items[0]).not.toHaveProperty("paragraphs");
  });

  it("rejects a forged search cursor even with a public SHA-256 digest", async () => {
    const read = tool(new MutableReader(fixture()), "search_manuscript");
    const first = await read.run({ query: "。", limit: 1 }, context()) as ContextPage;
    const decoded = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8")) as Record<string, unknown>;
    decoded.offset = 20_000;
    delete decoded.digest;
    decoded.digest = createHash("sha256").update(JSON.stringify(decoded)).digest("base64url");
    const forged = Buffer.from(JSON.stringify(decoded), "utf8").toString("base64url");
    await expect(read.validate?.({ query: "。", limit: 1, cursor: forged }, context())).resolves.toMatchObject({ ok: false, code: "stale-cursor" });
  });

  it("reads another chapter and rejects cross-project documents", async () => {
    const reader = new MutableReader(fixture());
    const read = tool(reader, "read_chapter");
    await expect(read.run({ documentId: "chapter-2" }, context())).resolves.toMatchObject({
      items: [expect.objectContaining({ documentId: "chapter-2", text: "〔第 1 段〕自行车铃响了。泥水漫过鞋面。" })],
      complete: true
    });
    await expect(read.validate?.({ documentId: "foreign" }, context())).resolves.toMatchObject({
      ok: false,
      code: "document-not-in-project"
    });
  });

  it("collects source versions from successful read tools into Runtime diagnostics", async () => {
    const reader = new MutableReader(fixture());
    const provider = new FakeProvider([
      toolCallEvents("read", "read_chapter", { documentId: "chapter-2" }),
      toolCallEvents("terminal", "finish_read_test", { answer: "done" })
    ]);
    const task: TaskProfile<Record<string, never>, { answer: string }> = {
      id: "read-test",
      version: "1",
      input: defineSchema("1", z.object({}).strict()),
      objective: "Read project context.",
      instructions: [],
      context: { contributors: [], availableSources: ["manuscript"] },
      tools: [{ toolName: "read_chapter", access: ["manuscript:read"], allowedEffects: ["none"] }],
      primaryTerminal: {
        name: "finish_read_test",
        description: "Finish",
        input: defineSchema("1", z.object({ answer: z.string() }).strict())
      },
      providerRequirements: ["native-tools"],
      activityMappingKey: "read-test",
      turns: { maxToolTurns: 16, maxTerminalAttempts: 3, proseResponse: "finalize" }
    };
    const runtime = new AgentRuntime({
      provider,
      tools: createProjectReadTools(reader),
      executionJournal: new MemoryExecutionJournal()
    });

    const outcome = await runtime.start(task, {}, project).result;
    expect(outcome.diagnostics.sourceVersions).toContainEqual({ source: "manuscript", id: "chapter-2", revision: 3 });
  });

  it("keeps paragraph numbers and source versions stable in the interaction snapshot", async () => {
    const reader = new MutableReader(fixture());
    reader.data.documents[1].content = content("第一段", "第二段", "第三段");
    const frozenContext = { ...context(), project: { ...project, snapshot: structuredClone(reader.data) } };
    const read = tool(reader, "read_manuscript_range");
    reader.data.documents[1].content = content("新插入段", "第一段", "第二段", "第三段");
    reader.data.documents[1].revision += 1;
    const result = await read.run({ documentId: "chapter-1", startParagraph: 2, endParagraph: 3 }, frozenContext) as ContextPage;
    expect(result.items[0]).toMatchObject({ text: "〔第 2 段〕第二段\n〔第 3 段〕第三段", revision: 7, startParagraph: 2, endParagraph: 3, paragraphCount: 3 });
  });

  it("reads inclusive paragraph ranges and rejects reversed, missing and out-of-range locations", async () => {
    const data = fixture();
    data.documents[1].content = content("第一段", "第二段", "第三段");
    const read = tool(new MutableReader(data), "read_manuscript_range");
    await expect(read.run({ documentId: "chapter-1", startParagraph: 2, endParagraph: 3 }, context())).resolves.toMatchObject({
      items: [expect.objectContaining({ text: "〔第 2 段〕第二段\n〔第 3 段〕第三段", startChar: 4, endChar: 11, startParagraph: 2, endParagraph: 3 })]
    });
    for (const range of [{ startParagraph: 3, endParagraph: 2 }, { startParagraph: 1, endParagraph: 99 }]) {
      await expect(read.validate?.({ documentId: "chapter-1", ...range }, context())).resolves.toMatchObject({ ok: false, code: "invalid-range" });
    }
    await expect(read.validate?.({ startParagraph: 1, endParagraph: 1 }, context())).resolves.toMatchObject({ ok: false });
    expect(() => read.input.parse({ documentId: "chapter-1", startParagraph: 0, endParagraph: 1 })).toThrow();
    expect(() => read.input.parse({ documentId: "chapter-1", startBlockId: "block-1" })).toThrow();
  });

  it("preserves internal paragraph whitespace and reports absolute Unicode coordinates", async () => {
    const data = fixture();
    data.documents[1].content = content("  🌊第一段  ", " 第二段 ");
    const read = tool(new MutableReader(data), "read_manuscript_range");
    await expect(read.run({ documentId: "chapter-1", startParagraph: 2, endParagraph: 2 }, context())).resolves.toMatchObject({
      items: [expect.objectContaining({ text: "〔第 2 段〕 第二段 ", startChar: 9, endChar: 14 })]
    });
  });

  it("provides chapter metadata and uses chapterless ranges in single mode", async () => {
    const data = fixture();
    const reader = new MutableReader(data);
    await expect(runPage(reader, "get_chapter_stats", { documentId: "chapter-2" })).resolves.toMatchObject({
      items: [expect.objectContaining({ documentId: "chapter-2", paragraphCount: 1, chapterNumber: 2, chapterCount: 2, revision: 3 })]
    });
    data.project.manuscriptMode = "single";
    data.documents = [document("chapter-1", "", 0, "第一段", 7)];
    await expect(runPage(reader, "read_manuscript_range", { startParagraph: 1, endParagraph: 1 })).resolves.toMatchObject({
      items: [expect.objectContaining({ text: "〔第 1 段〕第一段", manuscriptMode: "single" })]
    });
    await expect(tool(reader, "read_chapter").validate?.({ documentId: "chapter-1" }, context())).resolves.toMatchObject({ ok: false, code: "chapter-mode-required" });
  });

  it("searches repeatedly with query-bound cursors and rejects a changed query", async () => {
    const data = fixture();
    data.documents[1].content = content("湖边有风。湖里有光。湖底有泥。");
    const reader = new MutableReader(data);
    const search = tool(reader, "search_manuscript");
    const first = await search.run({ query: "湖", documentIds: ["chapter-1"], limit: 1 }, context()) as ContextPage;
    expect(first).toMatchObject({ complete: false, truncated: true, items: [expect.objectContaining({ documentId: "chapter-1" })] });
    const second = await search.run({ query: "湖", documentIds: ["chapter-1"], limit: 1, cursor: first.nextCursor }, context()) as ContextPage;
    expect((second.items[0] as { matchStart: number }).matchStart).toBeGreaterThan((first.items[0] as { matchStart: number }).matchStart);
    await expect(search.validate?.({ query: "铃", documentIds: ["chapter-1"], cursor: first.nextCursor }, context())).resolves.toMatchObject({
      ok: false,
      code: "stale-cursor"
    });
  });

  it("stops scanning after one page and its lookahead match", async () => {
    const data = fixture();
    data.documents[1].content = content("他".repeat(100));
    data.documents[0].content = content("他".repeat(100));
    const exec = RegExp.prototype.exec;
    let matchesScanned = 0;
    const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, value: string) {
      if (this.source === "他") matchesScanned += 1;
      return exec.call(this, value);
    });
    try {
      const result = await runPage(new MutableReader(data), "search_manuscript", { query: "他", limit: 1 });
      expect(result.items).toHaveLength(1);
      expect(result.complete).toBe(false);
      expect(matchesScanned).toBe(2);
    } finally { spy.mockRestore(); }
  });

  it("keeps pagination across chapters and exact case-insensitive Unicode excerpts", async () => {
    const data = fixture();
    data.documents[1].content = content("İ🌊Lake", "湖🌊", "结尾");
    data.documents[0].content = content("lake LAKE");
    const search = tool(new MutableReader(data), "search_manuscript");
    const input = { query: "LAKE", limit: 2, contextBeforeChars: 0, contextAfterChars: 0 };
    const first = await search.run(input, context()) as ContextPage;
    expect(first).toMatchObject({ complete: false, items: [
      { documentId: "chapter-1", excerpt: "Lake", matchStart: 2, matchEnd: 6, startParagraph: 1, endParagraph: 1 },
      { documentId: "chapter-2", excerpt: "lake", matchStart: 0, matchEnd: 4 }
    ] });
    const second = await search.run({ ...input, cursor: first.nextCursor }, context()) as ContextPage;
    expect(second).toMatchObject({ complete: true, items: [{ documentId: "chapter-2", excerpt: "LAKE", matchStart: 5, matchEnd: 9 }] });
    expect(second.nextCursor).toBeUndefined();
    const spanning = await search.run({ query: "湖🌊\n结", contextBeforeChars: 0, contextAfterChars: 0 }, context()) as ContextPage;
    expect(spanning.items).toMatchObject([{ excerpt: "湖🌊\n结", matchStart: 7, matchEnd: 11, startParagraph: 2, endParagraph: 3 }]);
  });

  it("reads and searches all 200,000 code points across 40 synthetic chapters", async () => {
    const data = fixture();
    const text = `${"他".repeat(4_998)}🌊尾`;
    data.documents = Array.from({ length: 40 }, (_, index) => document(`chapter-${index + 1}`, `第${index + 1}章`, index + 1, text, 7));
    const reader = new MutableReader(data);
    const full = await runPage(reader, "read_full_manuscript", {});
    expect(full.items).toHaveLength(40);
    expect(full.items.every((item) => (item as { text: string }).text.endsWith(text))).toBe(true);
    const common = await runPage(reader, "search_manuscript", { query: "他", limit: 1, contextBeforeChars: 0, contextAfterChars: 0 });
    expect(common).toMatchObject({ complete: false, items: [{ documentId: "chapter-1", excerpt: "他", matchStart: 0, matchEnd: 1 }] });
    const endings = await runPage(reader, "search_manuscript", { query: "🌊尾", contextBeforeChars: 0, contextAfterChars: 0 });
    expect(endings.complete).toBe(true);
    expect(endings.items).toHaveLength(40);
    expect(endings.items.every((item) => (item as { excerpt: string; matchStart: number; matchEnd: number }).excerpt === "🌊尾"
      && (item as { matchStart: number }).matchStart === 4_998 && (item as { matchEnd: number }).matchEnd === 5_000)).toBe(true);
  });

  it("gives search hits usable natural paragraph and chapter locations", async () => {
    const data = fixture();
    data.documents[1].content = content("湖边有风", "🌊铃声响了", "铃声很远");
    const result = await runPage(new MutableReader(data), "search_manuscript", { query: "铃声", documentIds: ["chapter-1"] });
    expect(result.items).toMatchObject([
      { startParagraph: 2, endParagraph: 2, paragraphCount: 3, chapterNumber: 1, chapterCount: 2 },
      { startParagraph: 3, endParagraph: 3, paragraphCount: 3, chapterNumber: 1, chapterCount: 2 }
    ]);
  });

  it("keeps search coordinates in the original Unicode text and treats query punctuation literally", async () => {
    const data = fixture();
    data.documents[1].content = content("İ🌊铃声", "[Lake]");
    const reader = new MutableReader(data);
    const result = await runPage(reader, "search_manuscript", { query: "铃声", documentIds: ["chapter-1"], contextBeforeChars: 0, contextAfterChars: 0 });
    expect(result.items[0]).toMatchObject({ matchStart: 2, matchEnd: 4, excerpt: "铃声", startParagraph: 1 });
    const literal = await runPage(reader, "search_manuscript", { query: "[lake]", documentIds: ["chapter-1"], contextBeforeChars: 0, contextAfterChars: 0 });
    expect(literal.items).toMatchObject([{ excerpt: "[Lake]", matchStart: 5, matchEnd: 11, startParagraph: 2 }]);
  });

  it("filters and paginates author annotations while preserving manuscript revisions", async () => {
    const reader = new MutableReader(fixture());
    const read = tool(reader, "read_annotations");
    const first = await read.run({ documentId: "chapter-1", limit: 1 }, context()) as ContextPage;
    expect(first).toMatchObject({
      complete: false,
      items: [expect.objectContaining({ id: "note-1" })],
      sourceVersions: expect.arrayContaining([
        { source: "manuscript", id: "chapter-1", revision: 7 },
        expect.objectContaining({ source: "author-annotations", id: "project-a" })
      ])
    });
    await expect(read.run({ documentId: "chapter-1", kinds: ["author-intent"] }, context())).resolves.toMatchObject({
      complete: true,
      items: [expect.objectContaining({ id: "intent-1", kind: "author-intent" })]
    });
    const all = await read.run({}, context()) as ContextPage;
    expect(all.items).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "foreign-note" })]));
  });

  it("invalidates an annotation cursor when the annotation collection changes", async () => {
    const reader = new MutableReader(fixture());
    const read = tool(reader, "read_annotations");
    const first = await read.run({ limit: 1 }, context()) as ContextPage;
    expect(first.nextCursor).toBeTruthy();

    reader.data.annotations.unshift(annotation("new-note", "chapter-1", "author-note", "新批注"));
    await expect(read.validate?.({ limit: 1, cursor: first.nextCursor }, context())).resolves.toMatchObject({
      ok: false,
      code: "stale-cursor"
    });
  });

});
