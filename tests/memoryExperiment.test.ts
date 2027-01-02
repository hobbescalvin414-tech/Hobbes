import { describe,expect,it } from "vitest";
import { z } from "zod";
import { MemoryExperiment, experimentBook, type Book } from "../src/app/memoryExperiment";
import { configuredEmbedding, type Embedding } from "../src/app/embedding";
import { AgentRuntime, MemoryExecutionJournal } from "../src/runtime";
import { defineSchema } from "../src/runtime/schema";
import { createModelProvider } from "../src/runtime/providers";
import { SqliteStore } from "../src/storage/SqliteStore";

const start = "她进屋前就知道信是假的。";
const notes = ["母亲不知道他已进屋","父亲在邮局上班","另一封信寄给了阿宁","她讨厌寒冷的冬天","他常在门外等候","邻居那天第一次来访","她在进屋前就知道信是假的"];
function book(lines: string[][], linked = false, claims = notes): Book {
  return { projectId:"fiction",chapters:lines.map((lines,i) => ({id:String(i),revision:1,lines})),
    notes:claims.map((text,i) => ({id:String(i),revision:1,text,sources: linked && i===6 ? [{documentId:"0",paragraph:1}] : []})) };
}
const signal = new AbortController().signal;
const synthetic: Embedding = { model:"test-only", async embed(texts) {
  return texts.map(t => [1,Number(t.includes("信")),Number(t.includes("进屋")),t.length/100]);
} };
const cases = [
  { id:"negation", text:[["她进屋前并不知道信是假的。"]], target:true },
  { id:"paraphrase", text:[["她进屋前早已清楚信是假的。"]], target:false },
  { id:"reveal", text:[[start],["母亲把那封假信压在桌角。","跨过门槛，她才第一次从母亲口中得知真相。"]], target:true },
  { id:"deletion", text:[[]], target:true },
  { id:"relocation", text:[["落雨了。",start]], target:false },
  { id:"other-letter", text:[[start],["另一封信寄给邻居的女儿，信上说下周要下雨。"]], target:false },
  { id:"punctuation", text:[["她进屋前就知道信是假的！"]], target:false },
  { id:"namesake", text:[[start],["同名的她在外地教人辨认假信。"]], target:false },
  { id:"held-out", text:[["离港前船长就知道灯塔熄灭了。"],["船出了港，水手才第一次告诉船长灯塔已经熄灭。"]], target:true }
];

describe("incremental memory experiment (no persistent mutations)",() => {
  it("keeps duplicate positions and reuses calculations across edits, moves and model versions",async () => {
    const engine = new MemoryExperiment(synthetic);
    const old = book([[start,start],["雨。"]],true);
    const changed = book([[start],["雨。"]],true);
    await engine.compare(old,old,signal);
    const result = await engine.compare(old,changed,signal);
    expect(result.computed).toBe(0);
    expect(result.candidates).toEqual((await new MemoryExperiment(synthetic).compare(old,changed,signal)).candidates);
    expect(result.candidates[0].oldTop).toHaveLength(3);
    const edited = await engine.compare(old,book([["她压根不知道。",start],["雨。"]],true),signal);
    expect(edited.candidates.find(c=>c.id==="6")?.direct).toBe(true);
    const many = book([[start,"信封上是假邮戳。","她指着伪造的日期。"]],true);
    many.notes[6].sources.push({documentId:"0",paragraph:2},{documentId:"0",paragraph:3});
    const some = await engine.compare(many,{...many,chapters:[{...many.chapters[0],lines:many.chapters[0].lines.slice(1)}]},signal);
    expect(some.candidates[0]).toMatchObject({direct:true,support:2,reason:"partial-loss"});
    await expect(engine.compare(old,{...old,projectId:"elsewhere"},signal)).rejects.toThrow();
    await expect(engine.compare(old,old,AbortSignal.abort())).rejects.toThrow();
    const first = engine.compare(old,book([["新段"]]),signal);
    await engine.compare(old,old,signal);
    await expect(first).rejects.toThrow("版本");
  });

  it("keeps the direct signal and separates polarity from similarity",async () => {
    const engine = new MemoryExperiment(synthetic);
    const results = await Promise.all(cases.map(async c => (await new MemoryExperiment(synthetic)
      .compare(book([[start]],true),book(c.text,true),signal)).candidates.find(x=>x.id==="6")!));
    expect(results[0].priority).toBeGreaterThan(results[1].priority);
    expect(results[3].direct).toBe(true);
    expect(results[4].direct).toBe(false);
    expect(results[6].reason).toBe("none");
    expect((await engine.compare(book([[start]]),book([[start]],false,[]),signal)).candidates).toEqual([]);
  });

  it("excludes strikes, index files and historical readings from inputs",() => {
    const store = new SqliteStore(":memory:");
    try {
      const project = store.createProject({ template:"single",projectTitle:"测试",documents:[{title:"",content:{
        schemaVersion:1,value:{type:"doc",content:[{type:"paragraph",content:[
          {type:"text",text:"旧文",marks:[{type:"strike"}]},{type:"text",text:"新文"}]}]}
      }}] });
      project.memory.files.push({...project.memory.files[0],path:"sample.md",content:"# 笔记\n她知道了。\n[目录](other.md)"});
      const input = experimentBook(project);
      expect(input.chapters[0].lines).toEqual(["新文"]);
      expect(input.notes.map(n=>n.text)).toEqual(["她知道了。"]);
    } finally {store.close();}
  });
});

const live = process.env.HOBBES_MEMORY_BENCHMARK === "1";
// Each old scene also supplies competing claims. No target is planted as the only
// old passage. The last column is held out from the model and ranking function.
const scenes = [
  ["小青说这是她头一次进黄宅。","小青从未来过黄宅","小青闭着眼穿过黄宅的三道门，掀开墙纸，取出她儿时藏在暗格里的牙。","冲突"],
  ["守门人认定北院的门锁只有一把钥匙。","北院只有一把钥匙","唯一登记的钥匙还封在展柜里。小武拿自己配的那把开了北院的锁。","冲突"],
  ["林伯在事故之后彻底失去了听力。","林伯事故后听不见声音","事故后的第三年，林伯背对着门，从两个孩子的脚步声里分辨出小女儿。","冲突"],
  ["芦河镇所有的船都在冬汛里沉了。","冬汛后全镇无船幸存","开春清点芦河镇的船，去年系在磨坊后的两只都安然无恙。","冲突"],
  ["何秋一直以为落款是姐姐的笔迹。","何秋相信信是姐姐签的","何秋给信换了新信封，仍把它和姐姐的遗物放在一起。","保留"],
  ["博物馆的铜铃一直悬在东廊。","东廊的铜铃仍在原处","游客在西廊买了一只同款的铜铃。","保留"]
];
const peers = [
  "黄宅的暗格藏在旧墙纸后","小青喜欢收集童年纪念品","黄宅后门通向长街","小青认得宅子的主人",
  "北院的锁上个月换过","守门人负责核对登记簿","展柜的钥匙归小武保管","配钥匙的师傅姓徐",
  "林伯家有两个女儿","小女儿习惯走后门","孩子们怕吵醒林伯","那场事故发生在三年前",
  "磨坊靠近芦河镇的码头","船夫开春才回到镇上","冬汛冲垮了河堤","磨坊主人每年都要清点船只",
  "何秋有一盒旧信封","姐姐留下很多遗物","何秋识字","信是从海边寄来的",
  "西廊有一家纪念品店","博物馆的游客多在下午入场","东廊早上闭馆","铜铃是城里的特产"
];
it.runIf(process.env.HOBBES_MEMORY_RANKS==="1")("reports unseen changes after recalibrating the cross-chapter score",async()=>{
  const fresh = [
    ["阿棠指着印刷机说，铅字她一个也认不得。","阿棠不识字","校样上有一枚颠倒的铅字，阿棠圈出它，又在行间写好三个错别字的正字。",
      "印刷机在楼下|校样由师傅保管|阿棠替师傅洗铅字|阿棠是印刷厂最小的学徒|厂里有三盒铅字|阿棠常替人磨墨|师傅眼神不好"],
    ["老葛给白马的左前蹄钉了枚月牙铁掌，那匹马在雪崩里死了。","老葛的坐骑已经死了","春天老葛回到马房，那匹左前蹄钉着月牙铁掌的白马正低头嚼草。",
      "马房是老葛盖的|白马爱吃青草|铁掌是老葛打的|马房里有三匹马|老葛每年春天上山|白马在马房里长大|月牙形蹄铁当地很流行"],
    ["银杏巷的六户人家在拆迁前全搬走了。","银杏巷拆迁时无人居住","推土机进银杏巷的那天，六号的宋家还住在原来的屋里。",
      "银杏巷六号朝南|宋家有五口人|推土机从北口进巷|银杏巷种着老树|拆迁办周末休息|宋家小孩喜欢看推土机|宋家的祖屋在城里"],
    ["出发前，许岚把旅行箱夹层里的红护照烧成了灰。","许岚出发前销毁了自己的护照","登机前许岚从旅行箱夹层取出那本红护照，递给边检。",
      "许岚的箱子有夹层|许岚怕坐飞机|许岚的红护照是新办的|许岚有两个旅行箱|边检认识许岚|机场登机口改了位置|许岚的机票放在箱底"]
  ];
  const claims = fresh.flatMap(s=>[s[1],...s[3].split("|")]);
  const old = fresh.flatMap(s=>[s[0],...s[3].split("|").map(p=>p+"。")]).map(p=>[p]);
  const engine = new MemoryExperiment(configuredEmbedding()!);
  for (const [i,s] of fresh.entries()) {
    const prior = book(old,false,claims);
    const after = book([...old,[s[2]]],false,claims);
    const {candidates} = await engine.compare(prior,after,signal);
    const rank = (field:"local"|"priority")=>[...candidates].sort((a,b)=>b[field]-a[field] || Number(a.id)-Number(b.id))
      .findIndex(c=>c.id===String(i*8))+1;
    console.log({fresh:i,B:rank("local"),C:rank("priority")});
  }
});
it.runIf(process.env.HOBBES_MEMORY_RANKS==="1")("reports misses with more same-scene competitors than reading slots",async()=>{
  const extra = [
    "黄宅正门有三道门闩","小青记得牙掉在初春","墙纸每年重贴","小青的妹妹生在黄宅","黄宅暗格装过一只手表",
    "小武曾经进过北院","展柜由守门人保管","北院每晚都要落锁","北院钥匙上拴着红绳","小武的父亲曾是锁匠",
    "林伯能认出女儿的字迹","小女儿在医院值夜班","林伯的两个孩子常回家","林伯家门外的楼梯很响","事故发生时两个女儿都在外地",
    "磨坊后有两根系船桩","芦河镇每年都办船会","冬汛来时船夫在磨坊","去年开春河上还有冰","船夫家有两只旧木船",
    "何秋记得姐姐的签名","何秋住的街上有家邮局","姐姐爱写长信","何秋的旧信装在纸盒里","遗物由何秋整理",
    "西廊纪念品店也卖明信片","东廊铜铃是去年挂上的","游客从西廊进入展厅","馆长收藏古铜铃","博物馆的纪念品都是仿制品"
  ];
  const claims = [...peers,...scenes.map(s=>s[1]),...extra];
  const lines = [...scenes.map(s=>[s[0]]),...peers.map(p=>[p+"。"]),...extra.map(p=>[p+"。"])];
  const engine = new MemoryExperiment(configuredEmbedding()!);
  for (const [i,scene] of scenes.entries()) {
    const prior = book(lines,false,claims);
    const next = book([...lines,[scene[2]]],false,claims);
    const { candidates } = await engine.compare(prior,next,signal);
    const rank = (field:"local"|"priority")=>[...candidates].sort((a,b)=>b[field]-a[field] || Number(a.id)-Number(b.id))
      .findIndex(c=>c.id===String(peers.length+i))+1;
    console.log({scene:i,expected:scene[3],B:rank("local"),C:rank("priority")});
    if (i===2 || i===3) console.log(JSON.stringify(candidates.slice(0,8).map(c=>[
      claims[Number(c.id)],c.local.toFixed(3),c.anchor?.score.toFixed(3),c.bridge.toFixed(3),c.spread,c.priority.toFixed(3)
    ])));
  }
});
it.runIf(process.env.HOBBES_MEMORY_TRANSFER==="1")("measures unseen cross-chapter disclosures separately from direct edits",async()=>{
  const engine = new MemoryExperiment(configuredEmbedding()!);
  const provider = createModelProvider({provider:"qwen",model:"qwen3.7-plus",baseURL:"https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKey:process.env.HOBBES_BENCHMARK_CHAT_KEY!});
  const runtime = new AgentRuntime({provider,executionJournal:new MemoryExecutionJournal(),tools:[]});
  const claims = [...peers,...scenes.map(s=>s[1])];
  const chapters = [...scenes.map(s=>[s[0]]),...peers.map(p=>[p+"。"])];
  const baseline = book(chapters,false,claims);
  const started = performance.now();
  const initial = await engine.compare(baseline,baseline,signal);
  console.log(JSON.stringify({model:initial.model,dimension:initial.dimension,strategy:initial.strategy,initialMs:Math.round(performance.now()-started),claims:claims.length}));
  const jobs = [];
  for (const [i,scene] of scenes.entries()) {
    const target = String(peers.length+i);
    const next = book([...chapters,[scene[2]]],false,claims);
    const groups: {linked:boolean;A:boolean;B:number;C:number;delta:number;reason:string;
      old?:number;new?:number;ms:number;ids:string[]}[] = [];
    const reads = new Map<string,{id:string;claim:string;earlier?:string;later?:string}>();
    for (const linked of [false,true]) {
      const notes = claims.map((text,n)=>({text,id:String(n),revision:1,sources:linked?[{documentId:String((n+scenes.length)%claims.length),paragraph:1}]:[]}));
      const t = performance.now();
      const {candidates} = await engine.compare({...baseline,notes},{...next,notes},signal);
      const rank = (field:"local"|"delta"|"priority")=>[...candidates].sort((a,b)=>b[field]-a[field] || Number(a.id)-Number(b.id)).findIndex(c=>c.id===target)+1;
      const c = candidates.find(c=>c.id===target)!;
      const shortlist = candidates.slice(0,5);
      groups.push({linked,A:c.direct,B:rank("local"),C:rank("priority"),delta:rank("delta"),reason:c.reason,
        old:c.anchor?.score,new:c.newHit?.score,ms:Math.round(performance.now()-t),ids:shortlist.map(x=>x.id)});
      for (const x of shortlist) reads.set(x.id,{id:x.id,claim:claims[Number(x.id)],earlier:x.anchor?.text,later:x.newHit?.text});
    }
    // With unchanged prior evidence, the two conditions can share a single blind read.
    expect(groups[0].ids).toEqual(groups[1].ids);
    jobs.push(async()=>{
      const outcome = await runtime.start({
        id:"transfer",version:"2",input:defineSchema("1",z.null()),objective:"逐项看现稿前后两处，判断后文是否支持判断、与之冲突、无关或信息不足。不要猜缺失情节。",
        instructions:[],context:{contributors:[],availableSources:[]},tools:[],localContext:[{kind:"candidate",authority:"manuscript",content:JSON.parse(JSON.stringify([...reads.values()]))}],
        primaryTerminal:{name:"classify",description:"每个编号一次",input:defineSchema("1",z.strictObject({
          labels:z.array(z.strictObject({id:z.string(),label:z.enum(["冲突","支持","无关","信息不足"])})).length(5)
        }).refine(v=>new Set(v.labels.map(l=>l.id)).size===5 && v.labels.every(l=>reads.has(l.id))))},
        turns:{maxToolTurns:1,maxTerminalAttempts:2,proseResponse:"finalize"},providerRequirements:[],activityMappingKey:"experiment"
      },null,{projectId:"fiction",currentDocumentId:"0",currentDocumentRevision:1}).result;
      const labels = outcome.value.labels;
      console.log(JSON.stringify({sample:i,groups,expected:scene[3],actual:labels.find(l=>l.id===target)?.label??"未入围",
        falseConflicts:labels.filter(l=>l.label==="冲突" && (l.id!==target || scene[3]!=="冲突")).map(l=>l.id),usage:outcome.diagnostics.usage}));
    });
  }
  for(let i=0;i<jobs.length;i+=2) await Promise.all(jobs.slice(i,i+2).map(run=>run()));
},600000);
it.runIf(live)("compares A/B/C, delta and blinded local D on synthetic Chinese fiction",async () => {
  const embedding = configuredEmbedding()!;
  const engine = new MemoryExperiment(embedding);
  const provider = createModelProvider({provider:"qwen",model:"qwen3.7-plus",baseURL:"https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKey:process.env.HOBBES_BENCHMARK_CHAT_KEY!});
  const runtime = new AgentRuntime({provider,executionJournal:new MemoryExecutionJournal(),tools:[]});
  const jobs: (() => Promise<void>)[] = [];
  let total = 0;
  const summary = { reads:0, falseConflicts:0, input:0, output:0, bHits:0, cHits:0, targets:0 };
  for (const linked of [false,true]) for (const sample of cases) {
    const held = sample.id==="held-out";
    const list = held ? [...notes.slice(0,6),"船长出港前已知灯塔熄灭"] : notes;
    const prior = book(held ? [sample.text[0]] : [[start]],linked,list);
    const next = book(sample.text,linked,list);
    const t = performance.now();
    const full = await engine.compare(prior,next,signal);
    const ms = Math.round(performance.now()-t);
    const {candidates} = full;
    const target = candidates.find(x=>x.id==="6")!;
    const rank = (field:"priority"|"local"|"delta") => [...candidates].sort((a,b)=>b[field]-a[field] || Number(a.id)-Number(b.id)).findIndex(x=>x.id==="6")+1;
    const top = candidates.filter(c => c.priority>0).slice(0,5);
    const local = top.map(c=>({id:c.id,claim:list[Number(c.id)],previous:c.oldHit?.text,updated:c.newHit?.text,
      context:c.newHit ? next.chapters[c.newHit.order].lines.slice(Math.max(0,c.newHit.paragraph-2),c.newHit.paragraph+1) : [],
      oldAnchor:c.anchor?.text,remainingDirectSources:c.support,
      survivingAnchor:c.anchor && next.chapters.find(d=>d.id===c.anchor?.documentId)?.lines.includes(c.anchor.text) ? c.anchor.text : null }));
    jobs.push(async () => {
    const outcome = local.length ? await runtime.start({
      id:"local-review",version:"1",input:defineSchema("1",z.null()),objective:"仅判断新稿相对于每条判断的局部证据，逐项返回。旧稿不算现稿，删去依据不等于反转。",
      instructions:[],context:{contributors:[],availableSources:[]},tools:[],localContext:[{kind:"candidate",authority:"ai-inference",content:JSON.parse(JSON.stringify(local))}],
      primaryTerminal:{name:"classify",description:"汇报各编号",input:defineSchema("1",z.strictObject({
        labels:z.array(z.strictObject({id:z.string(),label:z.enum(["支持","冲突","无关","信息不足"])})).length(local.length)
      }).refine(v=>new Set(v.labels.map(l=>l.id)).size===local.length && v.labels.every(l=>local.some(c=>c.id===l.id))))},turns:{maxToolTurns:1,maxTerminalAttempts:2,proseResponse:"finalize"},providerRequirements:[],activityMappingKey:"experiment"
    },null,{projectId:"fiction",currentDocumentId:"0",currentDocumentRevision:1}).result : undefined;
    const labels = outcome?.value.labels ?? [];
    const row = {sample:sample.id,linked,expected:sample.target,A:target.direct,B:target.local ? rank("local"):null,
      C:target.priority ? rank("priority"):null,deltaRank:rank("delta"),why:target.reason,score:target.priority.toFixed(3),
      old:target.oldHit?.score,new:target.newHit?.score,D:labels.find(l=>l.id==="6")?.label ?? "未入围",
      falseConflicts:labels.filter(l=>l.label==="冲突" && (l.id!=="6" || !["negation","reveal","held-out"].includes(sample.id))).length,
      reads:local.length,input:outcome?.diagnostics.usage.inputTokens,output:outcome?.diagnostics.usage.outputTokens,ms,computed:full.computed};
    total++;
    summary.input+=row.input??0;
    summary.output+=row.output??0;
    summary.reads+=row.reads;
    summary.falseConflicts+=row.falseConflicts;
    if (row.expected) {
      summary.targets++;
      summary.bHits+=Number(!!row.B && row.B<=5);
      summary.cHits+=Number(!!row.C && row.C<=5);
    }
    console.log(JSON.stringify(row));
    });
  }
  for (let i=0;i<jobs.length;i+=3) await Promise.all(jobs.slice(i,i+3).map(run => run()));
  console.log(JSON.stringify(summary));
  expect(total).toBe(cases.length*2);
},600000);

it.runIf(process.env.HOBBES_MEMORY_TRANSFER==="1")("checks partial support and distributed echoes against equal length controls",async()=>{
  const engine = new MemoryExperiment(configuredEmbedding()!);
  const many = book([[start,"信封上是假邮戳。","她指着伪造的日期。"]],true);
  many.notes[6].sources.push({documentId:"0",paragraph:2},{documentId:"0",paragraph:3});
  const some = await engine.compare(many,{...many,chapters:[{...many.chapters[0],lines:many.chapters[0].lines.slice(1)}]},signal);
  expect(some.candidates.find(c=>c.id==="6")).toMatchObject({direct:true,support:2,reason:"partial-loss"});
  const motif = "她每次离别都会听见空站台上的钟声。";
  const baseline = Array.from({length:5},()=>[motif,"今天有风。"]);
  const additions = ["远处传来一声轻响，列车开走了。","地里种着青菜，菜叶上还有露珠。"];
  expect(additions[0].length).toBe(additions[1].length);
  for (const [i,addition] of additions.entries()) {
    const claims = [...notes,motif];
    const result = await engine.compare(book(baseline,false,claims),book(baseline.map(lines=>[...lines,addition]),false,claims),signal);
    const c = result.candidates.find(c=>c.id===String(notes.length))!;
    console.log({model:result.model,dimension:result.dimension,strategy:result.strategy,spread:c.spread,similarity:c.newHit?.score});
    expect(c.currentTop.map(p=>p.text)).toEqual(c.oldTop.map(p=>p.text));
    expect(c.spread).toBe(i===0 ? 5 : 0);
  }
},60000);
