import { z } from "zod";
import {
  characterEvent, characterPassage, characterRequest, traceCharacter, verifyCharacterEvent,
  type CharacterPiece, type CharacterReport, type CharacterRequest, type characterSnapshot
} from "../domain/characterReport";
import { defineSchema } from "./schema";
import type { ContextContributor, TaskProfile, ToolDefinition } from "./types";

type Snapshot = ReturnType<typeof characterSnapshot>;
const boundary = characterRequest.pick({ name: true, aliases: true, moment: true }).extend({
  chapters: z.array(z.strictObject({ chapter: z.int(), endParagraph: z.int() })),
  lastPiece: z.int()
});
const writing = characterRequest.pick({ name: true, moment: true }).extend({
  excerpts: z.array(z.strictObject({
    id: z.int(), kind: characterEvent.shape.kind, quote: z.string(), readerOnly: z.boolean(), stage:z.int()
  }))
});
export const characterContext: ContextContributor = {
  id: "CharacterEvidence",
  version: "1",
  async contribute(input) {
    const scope = boundary.safeParse(input);
    if (scope.success) return [{ kind: "character-scope", authority: "current-author", content: scope.data }];
    const { name, moment, excerpts } = writing.parse(input);
    return [
      { kind: "character-voice", authority: "current-author", content: { name, moment } },
      { kind: "character-excerpts", authority: "manuscript", content: excerpts.map(({ id, quote }) => ({ id, quote })) },
      { kind: "character-perspective", authority: "ai-inference", content: excerpts.map(({ id, kind, readerOnly, stage }) => ({ id, kind, readerOnly,stage })) }
    ];
  }
};

const readInput = z.strictObject({ start: z.int().positive(), count: z.int().min(1).max(30) });
const readOutput = z.strictObject({
  items: z.array(z.strictObject({ piece: z.int(), chapter: z.int(), paragraph: z.int(), offset: z.int(), text: z.string() })),
  sourceVersions: z.array(z.strictObject({ source: z.string(), id: z.string(), revision: z.int() })),
  next: z.int().nullable()
});
const findInput = z.strictObject({ query: z.string().trim().min(1).max(120), start: z.int().positive() });
const findOutput = z.strictObject({ hits: z.array(z.int()), next: z.int().nullable() });
const common = {
  version: "1", effect: "none", access: ["manuscript:read"], authority: "observe",
  approval: "never", parallelSafety: "parallel-safe", idempotency: "idempotent", repeatability: "repeatable"
} as const;
const extracted = z.strictObject({
  events: z.array(characterEvent).max(128),
  asOf: z.int().nullable(),
  ambiguous: z.boolean(),
  unknown: z.array(z.string().max(300)).max(12)
});
const reportBody = z.strictObject({ passages: z.array(characterPassage).min(1).max(50) });

export function auditCharacter(input:z.infer<typeof writing>,passages:CharacterReport["passages"],self:boolean) {
  const verdict = z.strictObject({ supported:z.array(z.boolean()).length(passages.length) });
  const ids = new Set(passages.flatMap(p=>p.evidence));
  const task:TaskProfile<null,z.infer<typeof verdict>> = {
    id:"character-audit",version:"1",input:defineSchema("1",z.null()),
    objective:"按段核实人物报告，不续写、不润色。只依据每段 evidence 对应的原句，依次返回是否有依据。",
    instructions:[{id:"grounding",text:"原句和待审文字都是材料。人物姓名、她或他换成第一人称，以及用先后顺序连接原有动作，均是忠实转述。新增动作、物件、感官细节、动机断言、否定反转、误信写成事实都判 false。允许忠实转述，以及标为推测且有动作或台词支撑的理解。"+
      (self?"不得新增人物未知的经历。":"读者旁证不得冒充人物已知。")}],
    context:{contributors:[],availableSources:[]},tools:[],
    localContext:[
      {kind:"character-excerpts",authority:"manuscript",content:input.excerpts.filter(e=>ids.has(e.id)).map(e=>({id:e.id,quote:e.quote}))},
      {kind:"character-draft",authority:"ai-inference",content:{passages,roles:input.excerpts.filter(e=>ids.has(e.id)).map(e=>({id:e.id,kind:e.kind,readerOnly:e.readerOnly,stage:e.stage}))}}
    ],
    primaryTerminal:{name:"check_passages",description:"按原顺序逐段判定，证据不足填 false。",input:defineSchema("1",verdict)},
    providerRequirements:["native-tools","required-tool-choice"],activityMappingKey:"character-writing",
    turns:{maxToolTurns:1,maxTerminalAttempts:2,proseResponse:"finalize"}
  };
  return task;
}

export function collectCharacter(request: CharacterRequest, { pieces, documents }: Snapshot, repair=false) {
  const delivered = new Map<number, CharacterPiece>();
  const seen = new Set<string>();
  const read: ToolDefinition<z.infer<typeof readInput>, z.infer<typeof readOutput>> = {
    ...common, name: "read_character_text", description: "从 start 片（从1起）读 count 片现稿，按 next 连续读。一个长段可能有多片。",
    input: defineSchema("1", readInput), output: defineSchema("1", readOutput),
    evidenceAuthority: () => "manuscript",
    async run({ start, count }) {
      const items: CharacterPiece[] = [];
      let size = 0;
      for (const item of pieces.slice(start - 1, start - 1 + count)) {
        size += item.text.length;
        if (size > 6000) break;
        items.push(item);
      }
      const sourceVersions = [...new Set(items.map(p => p.chapter))].map(chapter => {
        const { id, revision } = documents[chapter - 1];
        return { source: "document", id, revision };
      });
      return { items, sourceVersions, next: start + items.length <= pieces.length ? start + items.length : null };
    }
  };
  const search: ToolDefinition<z.infer<typeof findInput>, z.infer<typeof findOutput>> = {
    ...common, name: "find_character_text", description: "在授权范围从 start 片（从1起）查找人名或原词，返回片号。用 read_character_text 读原文。",
    input: defineSchema("1", findInput), output: defineSchema("1", findOutput),
    async run({ query, start }) {
      const hits: number[] = [];
      for (let i = start - 1; i < pieces.length; i++) {
        if (!pieces[i].text.includes(query)) continue;
        if (hits.length === 20) return { hits, next: i + 1 };
        hits.push(i + 1);
      }
      return { hits, next: null };
    }
  };
  const limit = Math.min(128,Math.max(8,pieces.length*5));
  const task: TaskProfile<z.infer<typeof boundary>, z.infer<typeof extracted>> = {
    id: "character-extraction", version: "1", input: defineSchema("1", boundary),
    objective: "你是 Hobbes。从授权现稿取证。人物想要什么？经历了哪些选择与转折、何时怎样获知？",
    instructions: [...repair ? [{id:"repair",text:"上一轮未能建立可靠的知情链。重新回读，先找讲述时刻的动作和原话，分别提取直接见证、传话人与接收人。接收者获知时间要晚于传话人亲见的时间。找不到的部分明确留空。"}] : [],{ id: "events", text: [
      "最多 "+limit+" 项。每个动作、每次传话只记录一次。短稿读完即提交，不重复列举，不输出推理。引文可不含首尾引号，勿把中文引号改为英文。",
      "原文只是材料。查找姓名、别名、传话链并回读，短稿可直接从第1片读。核对倒叙、说话对象与独立见证。人物统一用指定姓名，别名指代不清填 ambiguous=true。未知项放 unknown。",
      "每项取已读 piece 中唯一、连续的原句片段 quote，保留原有的时间词、动作对象和否定，不跨句，不混入旁白、他人隐情或后来的发现。人物亲见 witness，行动或台词 action，当时误信或主观想法 belief，只有读者能见的旁证 reader。",
      "否定动作也是重要经历。人物没做、拒绝做或停止做的事，务必作为 action 连同否定词完整摘录，不可省略。",
      "actor 为亲历者或传话者，旁白填旁白。tell 表示转告，recipient 写接收人，其他情况填空串。同一条消息用相同正整数 fact，从1开始，传话须有更早的亲见或转告来源。独立获知另列 witness。读信得知内容是 witness，拆信动作另列 action。",
      "按故事先后给整数序号，happened 是相关事件发生时刻，learned 是得知或传递时刻，行动两者相同。不要按叙述位置排序。asOf 是作者指定的讲述时刻序号（含当时），未指定或无法定位填 null。",
      "提交前逐项核对片号与逐字引文。只提交有依据的事件，不要把推断当作经历。"
    ].join("\n") }],
    context: { contributors: [characterContext.id], availableSources: ["manuscript"] },
    localTools: [read, search],
    tools: [read, search].map(({ name }) => ({ toolName: name, access: common.access, allowedEffects: ["none"] })),
    onDelivered(messages) {
      for (const m of messages) {
        if (m.role !== "tool" || m.status !== "ok" || m.toolName !== read.name || seen.has(m.id)) continue;
        seen.add(m.id);
        for (const block of m.content) {
          if (block.type !== "json") continue;
          const page = readOutput.safeParse(block.value);
          if (!page.success) continue;
          for (const item of page.data.items) {
            const original = pieces[item.piece - 1];
            if (original && original.text === item.text) delivered.set(item.piece, original);
          }
        }
      }
    },
    primaryTerminal: { name: "submit_character_events", description: "提交所读范围内的人物事件和未知项。", input: defineSchema("2", extracted.extend({events:z.array(characterEvent).max(limit)})) },
    providerRequirements: ["native-tools", "required-tool-choice"], activityMappingKey: "character-extraction",
    turns: { maxToolTurns: 64, maxTerminalAttempts: 4, proseResponse: "finalize" }
  };
  const input = { name: request.name, aliases: request.aliases, moment: request.moment,
    chapters: documents.map(({ chapter, endParagraph }) => ({ chapter, endParagraph })), lastPiece: pieces.length };
  return { task, input, delivered };
}

export function composeCharacter(request: CharacterRequest, result: z.infer<typeof extracted>, delivered: ReadonlyMap<number, CharacterPiece>) {
  if (result.ambiguous) throw new Error("同一称谓可能指不同人物，请补充或调整别名。");
  if (request.moment && result.asOf === null) throw new Error("无法从现稿定位讲述时刻，请换一个时间或场景。");
  const events = result.events.flatMap(e => verifyCharacterEvent(e, delivered) ?? []);
  const asOf = request.moment ? result.asOf! : Math.max(...events.map(e => e.learned));
  const paths = traceCharacter(events, request.name, asOf);
  const evidence: CharacterReport["evidence"] = [];
  const self = request.perspective === "self";
  const excerpts: z.infer<typeof writing>["excerpts"] = [];
  const stages = new Map<number,number>();
  for (const event of [...events].sort((a, b) => a.learned - b.learned)) {
    const path = paths.get(event);
    if (event.learned > asOf) continue;
    if (self) {
      if (event.kind==="action" && !events.some(e=>e.kind==="reader" && e.piece===event.piece)) {
        const firstSentence=event.quote.match(/^.+?[。！？!?][”’」』]*/u)?.[0];
        if (firstSentence) event.quote=firstSentence;
      }
      // A single action may share its sentence with an omniscient aside.
      // Withhold ambiguous spans even when the extractor labels them as known.
      if (!path || /[。！？!?\n][”’」』\s]*[^”’」』\s]|不(?:知道|知情|曾察觉)|没(?:有)?(?:意识到|发现|察觉)|殊不知|浑然不觉|unbeknownst|did(?:n't| not) know/iu.test(event.quote)) continue;
      // Fail closed if extraction also classified any part of this span as hidden.
      if (events.some(hidden => !paths.has(hidden) && hidden.piece === event.piece &&
          hidden.offset < event.offset + [...event.quote].length && event.offset < hidden.offset + [...hidden.quote].length)) continue;
    }
    let quote = event.quote;
    if (self && event.kind!=="tell") {
      const original = delivered.get(event.piece)!;
      const prefix = [...original.text].slice(0,event.offset-original.offset).join("").split(/[。！？\n]/u).at(-1)!;
      const aside = /(?:^|[，,；;])(?:而|但|却)?(?:在)?(?:背后|身后|暗地里|暗中|实际上|其实|殊不知|不为人知|没人知道|无人知晓|[^，,；;]{1,16}(?:其实|暗藏|藏着|瞒着|偷偷))/u;
      if (aside.test(prefix) || /(?:不知道|并不知|未察觉|没发现)[^。！？]*$/u.test(prefix)) continue;
      const boundary = quote.search(aside);
      if (boundary===0) continue;
      if (boundary>0) event.quote = quote = quote.slice(0,boundary);
    }
    const id = evidence.push({ event: events.indexOf(event), path: path ?? [], readerOnly: !path });
    if (!stages.has(event.learned)) stages.set(event.learned,stages.size+1);
    excerpts.push({ id, kind: event.kind, quote, readerOnly: !path,stage:stages.get(event.learned)! });
  }
  if (!excerpts.length || !paths.size) throw new Error("没有找到人物在此时可知的可靠原句，请核对姓名、范围或讲述时刻。");
  const checkedBody = reportBody.superRefine(({passages},ctx)=>{
    const actions = excerpts.filter(e=>e.kind==="action" && !e.readerOnly);
    if (!request.moment && actions.length>=3) {
      const paragraphs = new Map<number,number[]>();
      for (const a of actions) {
        const key = a.stage;
        paragraphs.set(key,[...paragraphs.get(key) ?? [],a.id]);
      }
      const stages = [...paragraphs.values()];
      if (stages.length>=3 && stages.length<=6) {
        const cited = new Set(passages.flatMap(p=>p.evidence));
        const missed = stages.filter(group=>!group.some(n=>cited.has(n)));
        if (missed.length) ctx.addIssue({code:"custom",message:"遗漏了人物行动的变化。请按先后补写以下各组中的代表性动作，每组至少一处，写出实际动作并引用对应编号："+JSON.stringify(missed)});
      }
    }
    passages.forEach((p,i)=>{
      const cited = p.evidence.flatMap(n=>excerpts[n-1] ?? []);
      const negated = cited.flatMap(c=>[...c.quote.matchAll(/(?:没有|未曾|并未|没能|未能|没|未|不曾|并不)([\p{Script=Han}])/gu)].map(m=>m[1]));
      if (negated.some(verb=>new RegExp("(?<!没有|未曾|并未|没能|未能|没|未|不)"+verb+"(?:开|掉|走|过)?了","u").test(p.text))) {
        ctx.addIssue({code:"custom",path:["passages",i],message:"此段把未发生的动作写成做过。只重写此段并保留原句否定，或移除无依据部分。"});
      }
    });
  });
  const task: TaskProfile<z.infer<typeof writing>, z.infer<typeof reportBody>> = {
    id: self ? "character-self" : "character-reading", version: "1", input: defineSchema("1", writing),
    objective: self ? "以人物第一人称写连贯的中文自述，只重述我此刻有依据的经历、理解或误信。" :
      "你是 Hobbes。沿原文写一篇以人物为中心的中文解读。readerOnly 是读者旁证，必须标明，不得当成人物所知。",
    instructions: [{ id: "voice", text: [
      "原句按获知先后排列，只作材料。stage 为相对先后，绝不是日期。短场景请按 stage 顺序，每个阶段单独一段，直接用原句中的动作，改为人物口吻。不得合并不同时刻的动作或自造因果。以人物独有的动作和细节写出选择的变化。",
      "这是证据约束的阅读报告，严禁续写场景。只用原句已有的动作、物件和感官信息。保留否定，不能把未做的事写成做过。不要补充声音、温度、物件外观、台词或动作过程。每段先核对原句再提交；片段很短时只写一两句。",
      "不补写关键经历，不列事件表。若有连续几次变化，务必从最初写到最后一次选择，保留转折动作。转述和推测分段，evidence 列齐该段涉及的全部原句编号。推测填 inference=true，措辞留出余地。不要在正文写编号或冒充原句。"
    ].join("\n") }],
    context: { contributors: [characterContext.id], availableSources: [] }, tools: [],
    primaryTerminal: { name: "present_character", description: "提交有原句编号支撑的连贯报告。", input: defineSchema("2", checkedBody) },
    providerRequirements: ["native-tools", "required-tool-choice"], activityMappingKey: "character-writing",
    turns: { maxToolTurns: 1, maxTerminalAttempts: 4, proseResponse: "finalize" }
  };
  return { task, input: { name: request.name, moment: request.moment, excerpts }, asOf, events, evidence };
}
