import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthorProfiles } from "../src/app/authorProfiles";
import { WritingHistory } from "../src/storage/writingHistory";
import { SqliteStore } from "../src/storage/SqliteStore";
import { AgentRuntime, FakeProvider, toolCallEvents } from "../src/runtime";
import { parseDoc } from "../src/storage/writingGroups";
import { editBetween } from "../src/renderer/src/editor/writing";
import { createModelProvider } from "../src/runtime/providers";
import { createProjectReadTools } from "../src/runtime/projectContext";
import { reviewTask, reviewContextContributor } from "../src/runtime/reviewTask";
import { stuckQuestionTask, stuckNoteTask } from "../src/runtime/stuckTasks";
import { createProjectContextContributors, createStoreProjectReader } from "../src/runtime/projectContext";
import { memoryMaintenanceTask } from "../src/runtime/cruiseTasks";

let store: SqliteStore;
let profiles: AuthorProfiles;
let id: string;
const signal = new AbortController().signal;
const finish = (sources: string[] = [], key?: string) => toolCallEvents("save","save_observations",{
  observations:sources.length ? [{id:key,dimension:"声音",description:"保留铃声",scope:"回忆",sources}] : []
});
const expand = (id:string) => toolCallEvents("read-"+id,"read_writing_history",{id});
const runtime = (provider:FakeProvider) => new AgentRuntime({provider,executionJournal:store,tools:[],
  contextContributors:[reviewContextContributor,...createProjectContextContributors(createStoreProjectReader(store))]});
function group(seq:number) {
  const documentId = store.getProject(id).documents[0].id;
  const summary = { id:"H"+seq,seq,documentId,sessionId:"s",at:seq,depth:2,variants:3,returns:1,added:5,removed:4 };
  store.db.prepare("INSERT INTO writing_groups(project_id,document_id,seq,summary,strokes) VALUES (?,?,?,?,?)")
    .run(id,documentId,seq,JSON.stringify(summary),"[]");
}
class SampleHistory extends WritingHistory {
  override expand(projectId:string,through:number,key:string) {
    if (projectId!==id || Number(key.slice(1))>through) return {items:[]};
    return {items:[{ id:key+".1",seq:through,at:0,from:1,to:2,depth:1,children:1,before:"已删私稿",after:"铃声",
      source:"input",context:"邻文",length:6,truncated:false }]};
  }
}
beforeEach(()=>{
  store = new SqliteStore(":memory:");
  profiles = new AuthorProfiles(store,new SampleHistory(store.db));
  id = store.createProject({template:"single",projectTitle:"甲"}).project.id;
});
afterEach(()=>store.close());

describe("project author observations",()=>{
  it("withholds old inferences during correction and restores only independently reviewed ones",async()=>{
    group(1);
    const proposals = ["留白","听觉","叙事"].map(dimension=>({dimension,description:dimension+"旧观察",scope:"本书",sources:["H1"]}));
    const seed = toolCallEvents("seed","save_observations",{observations:proposals});
    const data = store.getProject(id);
    await profiles.observe(runtime(new FakeProvider([expand("H1"),seed])),data,signal);
    const [a,b,c] = profiles.read(id).observations;
    profiles.correct(id,"留白只限第一章");
    expect(profiles.attach(reviewTask,id).tools.some(t=>t.toolName==="find_author_observations")).toBe(false);
    const p = new FakeProvider([toolCallEvents("check","save_observations",{observations:[],reconsider:[
      {id:a.id,decision:"narrow",scope:"第一章",description:"留白"},
      {id:b.id,decision:"retain"},{id:c.id,decision:"withdraw"}
    ]})]);
    await profiles.observe(runtime(p),data,signal);
    expect(JSON.stringify(p.requests[0])).toContain("听觉旧观察");
    expect(profiles.read(id).observations).toEqual(expect.arrayContaining([b,expect.objectContaining({id:a.id,scope:"第一章",sources:["H1"]})]));
    expect(profiles.read(id).observations).toHaveLength(2);
    profiles.correct(id,"");
    expect(profiles.read(id)).toMatchObject({pendingCorrection:[],deferred:[],observations:[],periods:[]});
  });

  it("revisits an unexpanded return without treating it as new activity",async()=>{
    group(1);
    const data = store.getProject(id);
    await profiles.observe(runtime(new FakeProvider([finish()])),data,signal);
    expect(profiles.read(id).deferred).toEqual([1]);
    await profiles.observe(runtime(new FakeProvider([finish()])),data,signal);
    expect(profiles.read(id).deferred).toEqual([1]);
    await profiles.observe(runtime(new FakeProvider([expand("H1"),finish(["H1"])])),data,signal);
    expect(profiles.read(id)).toMatchObject({through:1,activity:[],deferred:[],verified:["H1"]});
  });

  it("keeps the summary on the first stuck turn and the matching review only",async()=>{
    const other = store.createProject({template:"single",projectTitle:"乙"}).project.id;
    profiles.correct(id,"甲书独有，要先给原句");
    expect(profiles.attach(stuckNoteTask,id)).toBe(stuckNoteTask);
    expect(profiles.attach(memoryMaintenanceTask,id)).toBe(memoryMaintenanceTask);
    expect(profiles.attach(stuckQuestionTask,other)).toBe(stuckQuestionTask);
    expect(JSON.stringify(profiles.attach(stuckQuestionTask,id))).toContain("甲书独有");
    for (const projectId of [id,other,id]) {
      const data = store.getProject(projectId);
      const doc = data.documents[0];
      const provider = new FakeProvider([toolCallEvents("done",reviewTask.primaryTerminal.name,{title:"评稿",content:"取舍"})]);
      await runtime(provider).start(profiles.attach(reviewTask,projectId),{
        scope:"full",focus:"这句太明白吗",documents:[{id:doc.id,revision:doc.revision,title:doc.title}]
      },{projectId,currentDocumentId:doc.id,currentDocumentRevision:doc.revision,snapshot:data}).result;
      expect(JSON.stringify(provider.requests[0]).includes("甲书独有")).toBe(projectId===id);
    }
    expect(profiles.inspect(other).summary).toBe("");
  });

  it("keeps raw edits out of initial inputs and reviews, promotes only after independent batches",async()=>{
    group(1);
    const p = new FakeProvider([expand("H1"),finish(["H1","H1.1"])]);
    await profiles.observe(runtime(p),store.getProject(id),signal);
    expect(JSON.stringify(p.requests[0])).not.toContain("已删私稿");
    expect(JSON.stringify(p.requests[1])).toContain("已删私稿");
    const first = profiles.read(id);
    expect(first.summary).toBe("");
    expect(first.verified).toEqual(["H1"]);
    expect(first.observations[0].sources).toEqual(["H1"]);
    group(2);
    await profiles.observe(runtime(new FakeProvider([expand("H2"),finish(["H2"],first.observations[0].id)])),store.getProject(id),signal);
    const attached = profiles.attach(reviewTask,id);
    expect(JSON.stringify(attached.localContext)).toContain("保留铃声");
    expect(attached.tools.map(g=>g.toolName)).toContain("find_author_observations");
    expect(attached.tools.map(g=>g.toolName)).not.toContain("read_writing_history");
    expect(JSON.stringify(attached)).not.toContain("已删私稿");
    expect(await profiles.observe(runtime(p),store.getProject(id),signal)).toBe(false);
  });

  it("rejects guesses, cancellation and stale clears without advancing or reviving history",async()=>{
    group(1);
    const data = store.getProject(id);
    await expect(profiles.observe(runtime(new FakeProvider([finish(["H1"])])),data,signal)).rejects.toThrow("未交付");
    await expect(profiles.observe(runtime(new FakeProvider([])),data,AbortSignal.abort())).rejects.toThrow();
    expect(profiles.read(id).through).toBe(0);
    const inFlight = profiles.observe(runtime(new FakeProvider([expand("H1"),finish(["H1"])])),data,signal);
    profiles.correct(id,"");
    expect(await inFlight).toBe(false);
    expect(profiles.read(id)).toMatchObject({generation:1,through:1,observations:[]});
    expect(await profiles.observe(runtime(new FakeProvider([])),data,signal)).toBe(false);
    expect(store.getProject(id)).toEqual(data);
  });

  it("retries an intervening correction once and leaves 421 for a later batch",async()=>{
    for(let seq=401;seq<=420;seq++) group(seq);
    const data = store.getProject(id);
    const provider = new FakeProvider([finish(),finish(),finish()]);
    const inFlight = profiles.observe(runtime(provider),data,signal);
    profiles.correct(id,"只限这一章");
    group(421);
    await inFlight;
    expect(profiles.read(id)).toMatchObject({through:420,summary:"只限这一章"});
    expect(JSON.stringify(provider.requests[1])).toContain("只限这一章");
    await profiles.observe(runtime(provider),data,signal);
    expect(profiles.read(id).sampled).toEqual(["H421"]);
    expect(profiles.inspect(id).diagnostics.conflicts).toBe(1);
  });
});
it.runIf(process.env.HOBBES_OBSERVE_BENCHMARK==="1")("samples real editing groups before and after a counterexample",async()=>{
  const provider = createModelProvider({provider:"qwen",model:"qwen3.7-plus",
    baseURL:"https://dashscope.aliyuncs.com/compatible-mode/v1",apiKey:process.env.HOBBES_BENCHMARK_CHAT_KEY!});
  const live = new AgentRuntime({ provider, executionJournal:store,tools:createProjectReadTools(createStoreProjectReader(store)) });
  const history = new WritingHistory(store.db);
  const observer = new AuthorProfiles(store,history);
  const doc = store.getProject(id).documents[0];
  let revision = doc.revision;
  for (const [index,versions] of [
    ["他十分想念父亲。","他等到天黑，没等到父亲。","门口那把竹椅又空了一天。"],
    ["她舍不得哥哥走。","她拉住哥哥的袖子。","她一遍遍替哥哥掸去袖口的灰。"],
    ["桌上又多了一副碗筷。","父亲已经去世三个月了。","父亲去世三个月了。她又摆了两副碗筷。"]
  ].entries()) {
    const docs = versions.map(text=>parseDoc(JSON.stringify({type:"doc",content:[{type:"paragraph",content:[{type:"text",text}]}]})));
    const edits = docs.slice(1).map((d,i)=>editBetween(docs[i],d,"replace")!);
    const sessionId = String(index);
    expect(history.append({projectId:id,documentId:doc.id,sessionId,batchId:sessionId,checkpoint:JSON.stringify(docs[0].toJSON()),edits})).toBe(true);
    store.saveDocument(doc.id,{schemaVersion:1,value:docs.at(-1)!.toJSON()},revision++);
    await observer.observe(live,store.getProject(id),AbortSignal.timeout(180000));
    const state = observer.read(id);
    console.log(JSON.stringify({index,summary:state.summary,sampled:state.sampled,verified:state.verified,observations:state.observations}));
    expect(state.through).toBeGreaterThan(0);
  }
},550000);
