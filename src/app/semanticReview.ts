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
type Pending = Position & { hash:string; removed?:string };
type Hint = Position & { path:string; revision:number; note:string; sources:Position[]; reason:string; target:string };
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
    localContext:[{kind:"semantic-review",authority:"ai-inference",content:JSON.parse(JSON.stringify(hints.map(({target,...hint})=>({...hint,length:target.length})))),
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
      if (call.toolName==="edit_memory_file") {
        const parsed = z.object({path:z.string(),edits:z.array(z.object({oldText:z.string(),newText:z.string(),
          replaceAll:z.boolean().optional()})).optional(),claims:z.array(z.object({text:z.string()})).optional()}).safeParse(input);
        if (!parsed.success) return missing;
        const {path,edits=[],claims=[]} = parsed.data;
        const allowed = new Set(hints.filter(h=>h.path===path).map(h=>h.target));
        if (edits.some(e=>e.replaceAll || !allowed.has(e.oldText)) ||
          claims.some(c=>!allowed.has(c.text) && !edits.some(e=>e.newText===c.text))) return "只能逐条修改本批已核实的判断，oldText 必须是完整的旧判断。";
      }
    },
    primaryTerminal:{...base.primaryTerminal,input:defineSchema("1",z.strictObject({}).refine(ready,missing))}
  };
}

// Only deletions need a temporary old excerpt. It is never presented to the
// model as current evidence and disappears with the queue entry.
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
  hasPending(id:string) {
    return !!this.library.semanticService(id) && !!this.db.prepare(
      "SELECT 1 FROM semantic_settings WHERE project_id=? AND pending IS NOT NULL AND pending!='[]'").get(id);
  }
  capture(data:ProjectData,previous?:CruiseBaseline) {
    const id = data.project.id;
    if (!previous || !this.library.semanticService(id)) return;
    const chapters = experimentBook(data).chapters;
    const pending = new Map<string,Pending>();
    const removed = (documentId:string,paragraph:number,text:string)=>{
      if (!text.trim()) return;
      const p = {documentId,paragraph,hash:hash(text),removed:text};
      pending.set(key(p)+p.hash,p);
    };
    for (const p of this.queue(id)) {
      if (p.removed) { pending.set(key(p)+p.hash,p); continue; }
      const chapter = chapters.find(c=>c.id===p.documentId);
      if (!chapter) continue;
      if (hash(chapter.lines[p.paragraph-1]??"")===p.hash) pending.set(key(p),p);
      else chapter.lines.forEach((line,index)=>{
        const moved = {...p,paragraph:index+1};
        if (hash(line)===p.hash) pending.set(key(moved),moved);
      });
    }
    for (const prior of previous.chapters) if (!chapters.some(c=>c.id===prior.id)) {
      prior.paragraphs.forEach((line,i)=>removed(prior.id,i+1,line.replace(/<del>[\s\S]*?<\/del>/gu,"")));
    }
    for (const chapter of chapters) {
      const old = previous.chapters.find(c=>c.id===chapter.id);
      if (old?.revision===chapter.revision) continue;
      const before = old?.paragraphs.map(p=>p.replace(/<del>[\s\S]*?<\/del>/gu,"")) ?? [];
      let paragraph = 0, oldNumber = 0;
      const current = new Set(chapter.lines);
      for (const delta of diffArrays(before,chapter.lines,{maxEditLength:1000}) ?? [
        {added:false,removed:true,value:before},{added:true,removed:false,value:chapter.lines}]) {
        if (delta.removed) {
          for (const text of delta.value) {
            oldNumber++;
            if (!current.has(text)) removed(chapter.id,oldNumber,text);
          }
          continue;
        }
        if (!delta.added) oldNumber += delta.value.length;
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
    const valid = queue.filter(p=>p.removed ? !book.chapters.some(c=>c.lines.includes(p.removed!)) : hash(line(p)??"")===p.hash);
    const batch = valid.slice(0,12);
    if (!batch.length || !book.notes.length) { this.save(id,[]); return false; }
    const parts = (text:string)=>text.match(/.{1,480}/gsu) ?? [];
    const fragments = batch.flatMap(p=>parts(p.removed ?? line(p)!).map(text=>({p,text})));
    const notes = book.notes.map(n=>parts(n.text));
    const inputs = [...new Set([...fragments.map(f=>f.text),...notes.flat()])];
    const started = Date.now();
    const metrics = { queue:queue.length, valid:valid.length, batch:batch.length, removed:batch.filter(p=>p.removed).length,
      notes:notes.length, inputs:inputs.length, model:access.service.model };
    const vectors = await access.service.embed(inputs,signal).catch(error=>{
      this.library.diagnose?.(id,"memory.embedding",signal.aborted?"语义复核取消":"语义复核向量失败",
        {...metrics,durationMs:Date.now()-started},signal.aborted?"warning":"error");
      throw error;
    });
    signal.throwIfAborted();
    if (vectors.length!==inputs.length) throw new Error("语义复核向量不完整");
    const byText = new Map(inputs.map((text,i)=>[text,vectors[i]]));
    const candidates = book.notes.flatMap((note,i)=>{
      const ranked = fragments.map(({p,text})=>({p,score:Math.max(...notes[i].map(n=>similarity(byText.get(text)!,byText.get(n)!)))}))
        .sort((a,b)=>b.score-a.score);
      const best = ranked[0].p;
      const nearby = book.chapters.find(c=>c.id===best.documentId && c.lines.some(t=>t.trim())) ?? book.chapters.find(c=>c.lines.some(t=>t.trim()));
      if (!nearby) return [];
      const documentId = nearby.id;
      let paragraph = Math.min(best.paragraph,nearby.lines.length);
      if (!nearby.lines[paragraph-1]?.trim()) paragraph=nearby.lines.findIndex(t=>t.trim())+1;
      const path = data.memory.files.find(f=>note.id.startsWith(f.path+"/"))!.path;
      return {score:ranked[0].score,hint:{documentId,paragraph,path,revision:note.revision,
        reason:best.removed?"旧段已删除；位置只指现存上下文。查找剩余支持，删除不等于反转。":"新段可能关联旧判断",
        target:note.text,note:note.id.slice(path.length+1),sources:note.sources.filter(p=>!!line(p)?.trim()).map(({documentId,paragraph})=>({documentId,paragraph}))}};
    }).filter(c=>c.score>=0.35).sort((a,b)=>b.score-a.score).slice(0,5);
    this.library.diagnose?.(id,"memory.ranking","记忆复核候选",{
      ...metrics,durationMs:Date.now()-started,threshold:0.35,
      candidates:candidates.map(({score,hint})=>({score,documentId:hint.documentId,paragraph:hint.paragraph,revision:hint.revision}))
    });
    if (candidates.length) {
      const task = reviewHints(candidates.map(c=>c.hint),id);
      const status = await maintain(this.runtime,this.memory,undefined,data,signal,undefined,undefined,undefined,undefined,task);
      this.library.diagnose?.(id,"memory.result","记忆复核结果",{status,durationMs:Date.now()-started},
        status==="failed"?"error":status==="deferred"?"warning":undefined);
      if (status==="failed" || status==="deferred") throw new Error("语义复核待重试");
    }
    signal.throwIfAborted();
    this.save(id,valid.slice(batch.length));
    return !!candidates.length;
  }
}
