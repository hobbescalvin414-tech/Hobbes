import { SqliteStore } from "../src/storage/SqliteStore";
import { WritingHistory } from "../src/storage/writingHistory";
import { AuthorProfiles } from "../src/app/authorProfiles";
import { RuntimeReviewService } from "../src/app/runtimeReview";
import { RuntimeStuckService } from "../src/app/runtimeStuck";
import { MemoryService } from "../src/app/memory/MemoryService";
import { ReaderService } from "../src/app/reader";
import { GraphService } from "../src/app/graphService";
import { Library } from "../src/app/library";
import { ModelRuntime } from "../src/main/modelRuntime";
import { createGraphTools } from "../src/runtime/graphTools";
import { reviewContextContributor } from "../src/runtime/reviewTask";
import { stuckSessionContextContributor } from "../src/runtime/stuckTasks";
import { createMemoryTools, createProjectContextContributors, createProjectReadTools, createStoreProjectReader, type ProviderAdapter } from "../src/runtime";

const paragraphs = ["父亲去世已经三个月了。", "母亲照旧摆了两副碗筷。", "她把一双筷子调了个头，让掉漆的那端朝着自己。"];
const question = "这次我故意直说死讯，要让读者先知道。摆两副碗筷是不是写得太明白？如有以往同类取舍或反例，请结合它们看，简答。";
const answer = "我要保留开头那句。重点是母亲仍把好用的筷子留给父亲。";
const summary = "过往写离别时偏爱含蓄，常用动作替代明说死讯。";
const example = "曾把死讯改为晾衣绳上少了一件衬衫。";

// The three conditions differ only in seeded profile state. No real manuscripts
// or credentials are needed by the fixture itself.
export async function evaluateProfiles(provider: ProviderAdapter, progress?: (item: unknown) => void) {
  const output = [];
  for (const mode of ["none", "short", "expanded"]) {
    for (const task of ["review", "stuck"]) {
      const store = new SqliteStore(":memory:");
      const turns: { terminal: string; profile: boolean; example: boolean; lookup: boolean; tools: string[];
        paragraphs: number[]; input: number; output: number; cached: number; bytes: number; changedProfile: boolean }[] = [];
      try {
        const data = store.createProject({ projectTitle: "晚饭", template: "single", documents: [{
          title: "", content: { schemaVersion: 1, value: { type: "doc", content: paragraphs.map(text =>
            ({ type: "paragraph", content: [{ type: "text", text }] })) } }
        }] });
        const projectId = data.project.id;
        const profiles = new AuthorProfiles(store, new WritingHistory(store.db));
        if (mode !== "none") {
          const state = { ...profiles.read(projectId), summary, revision: 1, observations: mode !== "expanded" ? [] : [{
            id: "synthetic", revision: 1, first: 1, last: 2, dimension: "离别、含蓄、死讯、动作",
            scope: "家庭场景", description: example, counterexample: "在葬礼场景中保留了明确死讯。", sources: ["synthetic-edit"]
          }] };
          store.db.prepare("INSERT INTO author_profiles(project_id,revision,state) VALUES (?,1,?)").run(projectId, JSON.stringify(state));
        }
        const measured: ProviderAdapter = {
          id: provider.id, model: provider.model, capabilities: m => provider.capabilities(m),
          countTokens: r => provider.countTokens(r), invalidateTokenCount: id => provider.invalidateTokenCount?.(id),
          async *stream(request, context) {
            const given = JSON.stringify(request.messages.filter(m => m.role === "user" || m.role === "tool"));
            const turn = {
              terminal: request.primaryTerminal.name, profile: given.includes(summary), example: given.includes(example),
              changedProfile: given.includes("第二轮不应读到的新偏好"),
              lookup: request.tools.some(t => t.name === "find_author_observations"),
              tools: request.messages.flatMap(m => m.role === "tool" ? [m.toolName] : []),
              paragraphs: paragraphs.flatMap((p, i) => given.includes(p) ? [i + 1] : []),
              input: 0, output: 0, cached: 0, bytes: Buffer.byteLength(JSON.stringify(request))
            };
            turns.push(turn);
            for await (const event of provider.stream(request, context)) {
              if (event.type === "usage") {
                turn.input += event.usage.inputTokens;
                turn.output += event.usage.outputTokens;
                turn.cached += event.usage.cacheReadTokens ?? 0;
              }
              yield event;
            }
          }
        };
        const reader = new ReaderService(store.story);
        const manuscript = createStoreProjectReader(store);
        const memory = new MemoryService(store);
        const runtime = new ModelRuntime(() => measured, {
          executionJournal: store,
          tools: [...createProjectReadTools(manuscript), ...createMemoryTools(memory), ...createGraphTools(new GraphService(store.story, store)), ...reader.tools],
          contextContributors: [...createProjectContextContributors(manuscript), reviewContextContributor, stuckSessionContextContributor, reader.context]
        }, profiles);
        const signal = AbortSignal.timeout(240000);
        if (task === "review") {
          const review = new RuntimeReviewService(store, runtime, memory, new Library(store.db));
          const report = await review.start({ projectId, scope: "full", focus: question }, signal);
          output.push({ mode, task, turns, content: report.content });
        } else {
          const stuck = new RuntimeStuckService(store, runtime, memory);
          const from = paragraphs[0].length + 3;
          const questionResult = await stuck.start({ documentId: data.documents[0].id, from,
            to: from + paragraphs[1].length, quote: paragraphs[1], difficulty: question }, signal);
          profiles.correct(projectId, "第二轮不应读到的新偏好");
          const reply = await stuck.reply(questionResult.sessionId, answer, signal);
          output.push({ mode, task, turns, recognition: questionResult.recognition, question: questionResult.question, draft: reply.draft.text });
        }
      } catch { output.push({ mode, task, turns, failed: true }); }
      finally { store.close(); progress?.(output.at(-1)); }
    }
  }
  return output;
}
