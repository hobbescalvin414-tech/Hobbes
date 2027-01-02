import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { diffArrays } from "diff";
import type { CruiseBaseline } from "../domain/cruise";
import type { ProjectData } from "../domain/project";
import { memoryMaintenanceTask } from "../runtime/cruiseTasks";
import type { AgentRuntime } from "../runtime/runtime";
import { defineSchema } from "../runtime/schema";
import { z } from "zod";
import { maintain } from "./cruise";
import type { Library } from "./library";
import type { MemoryService } from "./memory/MemoryService";
import { experimentBook } from "./memoryExperiment";

type Position = { documentId:string; paragraph:number };
type Pending = Position & { hash:string };
type Hint = Position & { path:string; revision:number; note:string; sources:Position[] };
const hash = (s:string)=>createHash("sha256").update(s).digest("hex");
const key = (p:Position)=>JSON.stringify([p.documentId,p.paragraph]);
const similarity = (a:number[],b:number[])=>{
  if (!a.length || a.length!==b.length) throw new Error("向量维度不一致");
  let dot=0,aa=0,bb=0;
  for (let i=0;i<a.length;i++) { dot+=a[i]*b[i]; aa+=a[i]**2; bb+=b[i]**2; }
  return dot/(Math.sqrt(aa*bb)||1);
};

export function reviewHints(hints:Hint[],projectId:string):typeof memoryMaintenanceTask {
  const read = new Set<string>();
  const files = new Set<string>();
  const required = hints.flatMap(h=>[h,...h.sources]);
  const ready = ()=>hints.every(h=>files.has(h.path)) && required.every(p=>read.has(key(p)));
  const missing = "请先读完待查的 Memory 文件、现稿段落和仍存在的原依据，再判断是否需要修改。";
  const base = memoryMaintenanceTask;
  return {
    ...base,id:"semantic-memory-review",version:"1",
    objective:"只核对本轮线索，不建图，不做全书整理。相似仅表示可能相关。证据不足时保留原判断，禁止猜测。",
    instructions:[...base.instructions.filter(i=>i.id!=="changes"),{id:"verify",text:missing+
      "线索按文件路径、判断编号或笔记行定位，逐条判断支持、冲突、无关或信息不足。只编辑已核实冲突的目标文件。"}],
    context:{contributors:[],availableSources:["manuscript","project-memory"]},
    tools:base.tools.filter(g=>["read_memory_file","list_memory_files","read_manuscript_range","read_chapter",
      "get_chapter_stats","get_manuscript_stats","edit_memory_file","commit_memory_changes"].includes(g.toolName)),
    localContext:[{kind:"semantic-review",authority:"ai-inference",content:JSON.parse(JSON.stringify(hints)),
      sourceVersions:hints.map(h=>({source:"project-memory-file",id:projectId+":"+h.path,revision:h.revision}))}],
    onDelivered(messages) {
      for (const m of messages) {
        if (m.role!=="tool" || m.status!=="ok") continue;
        const v = m.content.find(b=>b.type==="json")?.value;
        if (!v || typeof v!=="object" || Array.isArray(v)) continue;
        if (m.toolName==="read_memory_file" && v.status==="found" && typeof v.path==="string" &&
            hints.some(h=>h.path===v.path && h.revision===v.revision)) files.add(v.path);
        if (!["read_chapter","read_manuscript_range"].includes(m.toolName) || !Array.isArray(v.items)) continue;
        for (const item of v.items) {
          if (!item || typeof item!=="object" || Array.isArray(item) || typeof item.startParagraph!=="number" ||
              typeof item.endParagraph!=="number" || !item.text) continue;
          for (const p of required) if (p.documentId===item.documentId && p.paragraph>=item.startParagraph &&
            p.paragraph<=item.endParagraph) read.add(key(p));
        }
      }
    },
    checkEvidence(call) {
      if (call.toolName!=="edit_memory_file" && call.toolName!=="commit_memory_changes") return;
      if (!ready()) return missing;
      const input = call.parsedInput;
      if (call.toolName==="edit_memory_file" && (!input || typeof input!=="object" || Array.isArray(input) ||
          !hints.some(h=>h.path===input.path))) return "仅限本批核对过的记忆文件。";
    },
    primaryTerminal:{...base.primaryTerminal,input:defineSchema("1",z.strictObject({}).refine(ready,missing))}
  };
}

// The regular cruise never waits for embeddings. Keep only positions and hashes
// in its supplementary queue. The surviving text is always read from the live snapshot.
export class SemanticReview {
  constructor(private db:DatabaseSync,private library:Library,private runtime:Pick<AgentRuntime,"start">,
    private memory:MemoryService) {}
  private queue(id:string):Pending[] {
    const row = this.db.prepare("SELECT pending FROM semantic_settings WHERE project_id=?").get(id);
    return JSON.parse(String(row?.pending ?? "[]"));
  }
  private save(id:string,items:Pending[]) {
    this.db.prepare("UPDATE semantic_settings SET pending=? WHERE project_id=?").run(JSON.stringify(items),id);
  }
  capture(data:ProjectData,previous?:CruiseBaseline) {
    const id = data.project.id;
    if (!previous || !this.library.semanticService(id)) return;
    const chapters = experimentBook(data).chapters;
    const pending = new Map<string,Pending>();
    for (const p of this.queue(id)) {
      const chapter = chapters.find(c=>c.id===p.documentId);
      if (!chapter) continue;
      if (hash(chapter.lines[p.paragraph-1]??"")===p.hash) pending.set(key(p),p);
      else chapter.lines.forEach((line,index)=>{
        const moved = {...p,paragraph:index+1};
        if (hash(line)===p.hash) pending.set(key(moved),moved);
      });
    }
    for (const chapter of chapters) {
      const old = previous.chapters.find(c=>c.id===chapter.id);
      if (old?.revision===chapter.revision) continue;
      const before = old?.paragraphs.map(p=>p.replace(/<del>[\s\S]*?<\/del>/gu,"")) ?? [];
      let paragraph = 0;
      for (const delta of diffArrays(before,chapter.lines,{maxEditLength:1000}) ?? [{added:true,removed:false,value:chapter.lines}]) {
        if (delta.removed) continue;
        for (const line of delta.value) {
          const p = {documentId:chapter.id,paragraph:++paragraph,hash:hash(line)};
          if (delta.added && line.trim()) pending.set(key(p),p);
        }
      }
    }
    this.save(id,[...pending.values()]);
  }
  async run(data:ProjectData,signal:AbortSignal):Promise<boolean> {
    const id = data.project.id;
    const access = this.library.semanticService(id);
    if (!access) return false;
    const queue = this.queue(id);
    if (!queue.length) return false;
    signal = AbortSignal.any([signal,access.signal]);
    const book = experimentBook(data);
    const line = (p:Position)=>book.chapters.find(c=>c.id===p.documentId)?.lines[p.paragraph-1];
    const valid = queue.filter(p=>hash(line(p)??"")===p.hash);
    const batch = valid.slice(0,12);
    if (!batch.length || !book.notes.length) { this.save(id,[]); return false; }
    const inputs = [...batch.map(p=>line(p)!),...book.notes.map(n=>n.text)];
    const vectors = await access.service.embed(inputs.map(s=>[...s].slice(0,1600).join("")),signal);
    signal.throwIfAborted();
    if (vectors.length!==inputs.length) throw new Error("语义复核向量不完整");
    const candidates = book.notes.map((note,i)=>{
      const ranked = batch.map((p,j)=>({p,score:similarity(vectors[j],vectors[batch.length+i])})).sort((a,b)=>b.score-a.score);
      const {documentId,paragraph} = ranked[0].p;
      const path = data.memory.files.find(f=>note.id.startsWith(f.path+"/"))!.path;
      return {score:ranked[0].score,hint:{documentId,paragraph,path,revision:note.revision,
        note:note.id.slice(path.length+1),sources:note.sources.filter(p=>!!line(p)?.trim()).map(({documentId,paragraph})=>({documentId,paragraph}))}};
    }).filter(c=>c.score>=0.35).sort((a,b)=>b.score-a.score).slice(0,5);
    if (candidates.length) {
      const task = reviewHints(candidates.map(c=>c.hint),id);
      const status = await maintain(this.runtime,this.memory,undefined,data,signal,undefined,undefined,undefined,undefined,task);
      if (status==="failed" || status==="deferred") throw new Error("语义复核待重试");
    }
    signal.throwIfAborted();
    this.save(id,valid.slice(batch.length));
    return !!candidates.length;
  }
}
