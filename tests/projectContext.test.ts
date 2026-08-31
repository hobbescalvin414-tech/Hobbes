import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Annotation } from "../src/domain/annotation";
import type { Document, DocumentContent } from "../src/domain/document";
import type { ProjectMemoryItem } from "../src/domain/memory";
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

function memory(id: string, kind: ProjectMemoryItem["kind"], statement: string): ProjectMemoryItem {
  return {
    id,
    projectId: "project-a",
    topicKey: id,
    kind,
    statement,
    certainty: "confirmed",
    source: "author-correction",
    status: "active",
    generation: 4,
    createdAt: "2026-08-30T00:00:00.000Z",
    updatedAt: "2026-08-30T00:00:00.000Z"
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
      generation: 4,
      items: [
        memory("disclosure", "constraint", "叙述者知道，读者暂时不知道"),
        memory("ending", "intent", "真相只在临近结尾时揭示"),
        memory("question", "open-question", "成年段落从哪里切入"),
        { ...memory("foreign-memory", "constraint", "不应泄露的记忆"), projectId: "project-b" }
      ]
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
  it("assembles focus, nearby text, author input, annotations, and memory in declared order", async () => {
    const reader = new MutableReader(fixture());
    const contributors = createProjectContextContributors(reader);
    const ids = contributors.map((item) => item.id);
    expect(ids).toEqual([
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus,
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby,
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.authorInput,
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations,
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.memory,
      PROJECT_CONTEXT_CONTRIBUTOR_IDS.storyInfo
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
    expect(results[4][0]).toMatchObject({
      kind: "project-memory",
      authority: "project-memory",
      content: { generation: 4 },
      sourceVersions: [{ source: "project-memory", id: "project-a", revision: 4 }]
    });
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
          PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations,
          PROJECT_CONTEXT_CONTRIBUTOR_IDS.memory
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
      activityMappingKey: "context-test"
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
    expect(requestText).toContain("结尾前不揭示死亡");
    expect(requestText).toContain("叙述者知道，读者暂时不知道");
    expect(requestText).not.toContain("怎样控制揭示时机？");
    expect(outcome.diagnostics.sourceVersions).toEqual(expect.arrayContaining([
      { source: "manuscript", id: "chapter-1", revision: 7 },
      { source: "project-memory", id: "project-a", revision: 4 }
    ]));
    expect(events.filter((event) => event.type === "context/preparing")).toHaveLength(4);
  });

  it("allocates the 50k chapter window as 40k/5k/5k for a long active chapter", async () => {
    const data = fixture();
    data.documents = [
      document("previous", "Previous", 0, "前".repeat(20_000), 1),
      document("chapter-1", "Active", 1, `${"中".repeat(30_000)}目标${"中".repeat(30_000)}`, 7),
      document("next", "Next", 2, "后".repeat(20_000), 1)
    ];
    const nearby = createProjectContextContributors(new MutableReader(data)).find((item) => item.id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby)!;
    const result = await nearby.contribute({ selectedText: "目标", anchor: { documentId: "chapter-1", revision: 7, from: 30_001, to: 30_003, quote: "目标" } }, project);
    const fragments = (result[0].content as { fragments: Array<{ text: string }> }).fragments;

    expect(fragments.map((fragment) => [...fragment.text].length)).toEqual([5_000, 40_000, 5_000]);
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

    expect(fragments.map((fragment) => [...fragment.text].length)).toEqual([20_000, 10_000, 20_000]);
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

    expect(fragments.map((fragment) => [...fragment.text].length)).toEqual([10_000, 40_000]);
    expect(fragments[0]).toMatchObject({ includedStart: 0, includedEnd: 10_000, complete: true });
    expect(fragments[1]).toMatchObject({ includedStart: 0, includedEnd: 40_000, complete: false });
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
      providerRequirements: ["native-tools"], activityMappingKey: "test"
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
    const text = `开头目标${"甲".repeat(60_000)}后段目标${"乙".repeat(60_000)}`;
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
    expect([...nearbyText].length).toBe(45_000);
  });

  it("maps a ProseMirror anchor to the matching repeated selection", async () => {
    const data = fixture();
    const text = `开头目标${"甲".repeat(60_000)}后段目标${"乙".repeat(60_000)}`;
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
  it("paginates manuscript text by Unicode code point without splitting emoji", async () => {
    const data = fixture();
    data.documents = [document("chapter-1", "", 0, "🌊甲", 7)];
    const first = await runPage(new MutableReader(data), "read_chapter", { documentId: "chapter-1", targetChars: 1 });
    const item = first.items[0] as { text: string; startChar: number; endChar: number };

    expect(item).toEqual(expect.objectContaining({ text: "🌊", startChar: 0, endChar: 1 }));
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

  it("reads a long full manuscript completely through explicit repeatable pages", async () => {
    const data = fixture();
    data.documents = [
      document("chapter-1", "第一章", 1, "湖".repeat(14_000), 7),
      document("chapter-2", "第二章", 2, "铃".repeat(13_000), 3)
    ];
    const reader = new MutableReader(data);
    const read = tool(reader, "read_full_manuscript");
    const collected: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const result = await read.run({ targetChars: 10_000, ...(cursor ? { cursor } : {}) }, context()) as ContextPage;
      pages += 1;
      collected.push(...result.items.map((item) => (item as { text: string }).text));
      expect(result.truncated).toBe(!result.complete);
      cursor = result.nextCursor;
    } while (cursor);

    expect(pages).toBe(3);
    expect(collected.join("")).toBe("湖".repeat(14_000) + "铃".repeat(13_000));
  });

  it("rejects a forged cursor even when the caller recomputes a public SHA-256 digest", async () => {
    const data = fixture();
    data.documents = [document("chapter-1", "第一章", 1, "湖".repeat(20_000), 7)];
    const reader = new MutableReader(data);
    const read = tool(reader, "read_full_manuscript");
    const first = await read.run({ targetChars: 1_000 }, context()) as ContextPage;
    const decoded = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8")) as Record<string, unknown>;
    decoded.offset = 20_000;
    delete decoded.digest;
    decoded.digest = createHash("sha256").update(JSON.stringify(decoded)).digest("base64url");
    const forged = Buffer.from(JSON.stringify(decoded), "utf8").toString("base64url");

    await expect(read.validate?.({ targetChars: 1_000, cursor: forged }, context())).resolves.toMatchObject({
      ok: false,
      code: "stale-cursor"
    });
  });

  it("reads another chapter and rejects cross-project documents", async () => {
    const reader = new MutableReader(fixture());
    const read = tool(reader, "read_chapter");
    await expect(read.run({ documentId: "chapter-2" }, context())).resolves.toMatchObject({
      items: [expect.objectContaining({ documentId: "chapter-2", text: "自行车铃响了。泥水漫过鞋面。" })],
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
      activityMappingKey: "read-test"
    };
    const runtime = new AgentRuntime({
      provider,
      tools: createProjectReadTools(reader),
      executionJournal: new MemoryExecutionJournal()
    });

    const outcome = await runtime.start(task, {}, project).result;
    expect(outcome.diagnostics.sourceVersions).toContainEqual({ source: "manuscript", id: "chapter-2", revision: 3 });
  });

  it("rejects a cursor after the chapter revision changes", async () => {
    const data = fixture();
    data.documents = [document("chapter-1", "第一章", 1, "水".repeat(20_000), 7)];
    const reader = new MutableReader(data);
    const read = tool(reader, "read_chapter");
    const first = await read.run({ documentId: "chapter-1", targetChars: 8_000 }, context()) as ContextPage;
    expect(first.nextCursor).toBeTruthy();

    reader.data.documents[0].revision = 8;
    await expect(read.validate?.({ documentId: "chapter-1", cursor: first.nextCursor }, {
      ...context(),
      project: { ...project, currentDocumentRevision: 8 }
    })).resolves.toMatchObject({ ok: false, code: "stale-cursor" });
  });

  it("rejects a chapter cursor after its title or project structure revision changes", async () => {
    const data = fixture();
    data.documents = [document("chapter-1", "旧标题", 0, "水".repeat(20_000), 7)];
    const reader = new MutableReader(data);
    const read = tool(reader, "read_chapter");
    const first = await read.run({ documentId: "chapter-1", targetChars: 1_000 }, context()) as ContextPage;
    reader.data.documents[0].title = "新标题";
    reader.data.project.structureRevision += 1;

    await expect(read.validate?.({ documentId: "chapter-1", cursor: first.nextCursor }, context())).resolves.toMatchObject({
      ok: false,
      code: "stale-cursor"
    });
  });

  it("rejects a cursor whose offset was modified", async () => {
    const data = fixture();
    data.documents = [document("chapter-1", "第一章", 1, "水".repeat(20_000), 7)];
    const reader = new MutableReader(data);
    const read = tool(reader, "read_chapter");
    const first = await read.run({ documentId: "chapter-1", targetChars: 1_000 }, context()) as ContextPage;
    const decoded = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8")) as Record<string, unknown>;
    decoded.offset = 19_999;
    const tampered = Buffer.from(JSON.stringify(decoded), "utf8").toString("base64url");

    await expect(read.validate?.({ documentId: "chapter-1", cursor: tampered }, context())).resolves.toMatchObject({
      ok: false,
      code: "stale-cursor"
    });
  });

  it("reads block ranges and rejects reversed ranges", async () => {
    const data = fixture();
    data.documents[1].content = content("第一段", "第二段", "第三段");
    const reader = new MutableReader(data);
    const read = tool(reader, "read_manuscript_range");
    await expect(read.run({ documentId: "chapter-1", startBlockId: "block-1", endBlockId: "block-2" }, context())).resolves.toMatchObject({
      items: [expect.objectContaining({ text: "第二段\n第三段", startChar: 4, endChar: 11, startBlockId: "block-1", endBlockId: "block-2" })]
    });
    const first = await read.run({ documentId: "chapter-1", startBlockId: "block-1", endBlockId: "block-2", targetChars: 3 }, context()) as ContextPage;
    const second = await read.run({ documentId: "chapter-1", startBlockId: "block-1", endBlockId: "block-2", targetChars: 3, cursor: first.nextCursor }, context()) as ContextPage;
    expect(first.items[0]).toMatchObject({ startChar: 4, endChar: 7 });
    expect(second.items[0]).toMatchObject({ startChar: 7, endChar: 10 });
    await expect(read.validate?.({ documentId: "chapter-1", startBlockId: "block-2", endBlockId: "block-1" }, context())).resolves.toMatchObject({
      ok: false,
      code: "invalid-range"
    });
    await expect(read.validate?.({ documentId: "chapter-1", startBlockId: "block-99" }, context())).resolves.toMatchObject({
      ok: false,
      code: "invalid-range"
    });
  });

  it("preserves internal block whitespace and reports absolute range coordinates", async () => {
    const data = fixture();
    data.documents[1].content = content("  第一段  ", " 第二段 ");
    const reader = new MutableReader(data);
    const read = tool(reader, "read_manuscript_range");

    await expect(read.run({ documentId: "chapter-1", startBlockId: "block-1", endBlockId: "block-1" }, context())).resolves.toMatchObject({
      items: [expect.objectContaining({ text: " 第二段 ", startChar: 8, endChar: 13 })]
    });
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

  it("filters project memory and invalidates cursors when the generation changes", async () => {
    const reader = new MutableReader(fixture());
    const read = tool(reader, "read_project_memory");
    const first = await read.run({ kinds: ["constraint", "intent"], limit: 1 }, context()) as ContextPage;
    expect(first).toMatchObject({
      complete: false,
      sourceVersions: [{ source: "project-memory", id: "project-a", revision: 4 }]
    });
    await expect(read.run({ query: "真相" }, context())).resolves.toMatchObject({
      items: [expect.objectContaining({ id: "ending" })]
    });
    const all = await read.run({}, context()) as ContextPage;
    expect(all.items).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "foreign-memory" })]));

    reader.data.memory.generation = 5;
    await expect(read.validate?.({ kinds: ["constraint", "intent"], cursor: first.nextCursor }, context())).resolves.toMatchObject({
      ok: false,
      code: "stale-cursor"
    });
  });
});
