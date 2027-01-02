import { CharacterReports } from "../src/app/characterReports";
import { characterContext } from "../src/runtime/characterTasks";
import { AgentRuntime } from "../src/runtime/runtime";
import type { ProviderAdapter } from "../src/runtime/types";
import { SqliteStore } from "../src/storage/SqliteStore";

const letter = [
  "次日早饭后，阿宁告诉璇：“信里说青桥已经拆了。”璇摊开地图，把桥边的铅笔圈擦掉了。",
  "前一晚，璇从门缝里捡起一封信。她没有拆，拿茶杯把它压平。她不知道，里面写着青桥已经拆了。",
  "次日清晨，阿宁独自拆了信，读到青桥已经拆了。"
];
const waiting = [
  "第一天，璇抢到靠窗的两张座，一张自己坐，一张放围巾。散场时围巾还在。",
  "第二天，璇把围巾叠成一小块，来人问旁边有人吗，她点了头。第二张座又空了一场。",
  "第三天，璇只买了一张票。她把围巾搭上自己的肩，坐到过道边。"
];

// Called by an isolated desktop test host with an already authorized adapter.
export async function evaluateCharacter(provider: ProviderAdapter, progress?: (item: unknown) => void) {
  const store = new SqliteStore(":memory:");
  const results = [];
  try {
    for (const sample of [
      { label: "before", text: letter, moment: "前一晚，刚压平信时", knows: false },
      { label: "after", text: letter, moment: "次日早饭后，擦掉铅笔圈时", knows: true },
      { label: "waiting", text: waiting, moment: "", knows: false }
    ]) {
      const data = store.createProject({ template: "single", projectTitle: "隔离标题", documents: [{
        title: "隔离标题",
        content: { schemaVersion: 1, value: { type: "doc", content: sample.text.map(text => ({ type: "paragraph", content: [{ type: "text", text }] })) } }
      }] });
      const stats = { requests: 0, input: 0, output: 0, writing: 0, leakedTitle: false, sawBridge: false, unexpectedTools: false };
      const measured: ProviderAdapter = {
        id: provider.id, model: provider.model, capabilities: m => provider.capabilities(m),
        countTokens: r => provider.countTokens(r),
        invalidateTokenCount: id => provider.invalidateTokenCount?.(id),
        async *stream(request, context) {
          stats.requests++;
          const payload = JSON.stringify(request);
          stats.leakedTitle ||= payload.includes("隔离标题");
          if (request.primaryTerminal.name === "present_character") {
            stats.writing++;
            stats.sawBridge ||= payload.includes("青桥");
            stats.unexpectedTools ||= !!request.tools.length;
          }
          for await (const event of provider.stream(request, context)) {
            if (event.type === "usage") {
              stats.input += event.usage.inputTokens;
              stats.output += event.usage.outputTokens;
            }
            yield event;
          }
        }
      };
      const service = new CharacterReports(store, () => new AgentRuntime({
        provider: measured, executionJournal: store, contextContributors: [characterContext], tools: []
      }));
      try {
        const { report, saved } = await service.start({
          projectId: data.project.id, name: "璇", aliases: [], perspective: "self", moment: sample.moment
        }, AbortSignal.timeout(240_000));
        const prose = report.passages.map(p => p.text).join("\n");
        const contradicted = /(?<!没有|未|没|不曾|并未)拆开了?(?:信|它|。)/u.test(prose);
        const ok = saved && !contradicted && !stats.unexpectedTools && !stats.leakedTitle && stats.sawBridge === sample.knows &&
          (sample.label === "waiting" ? /两张|两个|两座/u.test(prose) && /点头|点了头|叠/u.test(prose) &&
            /一张票|过道|肩/u.test(prose) : /桥/u.test(prose) === sample.knows);
        results.push({ sample: sample.label, ok, stats, prose, excerpts: report.evidence.map(e => report.events[e.event].quote) });
      } catch {
        results.push({ sample: sample.label, ok: false, stage: stats.writing ? "writing" : "extraction", stats });
      }
      progress?.(results.at(-1));
    }
    return results;
  } finally { store.close(); }
}
