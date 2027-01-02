import { createHash } from "node:crypto";
import { projectManuscriptParagraphs, visitManuscriptText } from "../domain/manuscript";
import { orderedDocuments, type ProjectData } from "../domain/project";
import type { Embedding } from "./embedding";

export const strategy = "sentence-480/nfc-1";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const normalize = (s: string) => s.normalize("NFC").replace(/[\p{P}\s]/gu,"");
export type Chapter = { id: string; revision: number; lines: string[] };
export type Note = { id: string; revision: number; text: string; sources: { documentId: string; paragraph: number }[] };
export type Book = { projectId: string; chapters: Chapter[]; notes: Note[] };

export function experimentBook(data: ProjectData): Book {
  const chapters = orderedDocuments(data).map(d => {
    const chars: string[] = [];
    visitManuscriptText(d.content,(part,struck) => {
      for (const c of part) chars.push(struck ? "" : c);
    });
    return { id: d.id, revision: d.revision, lines: projectManuscriptParagraphs(d.content)
      .map(p => chars.slice(p.startChar,p.endChar).join("")) };
  });
  const notes = data.memory.files.filter(f => f.path !== "MEMORY.md").flatMap(f => {
    const claims = f.claims ?? [];
    const body = f.content.split(/\r?\n/u).map(s => s.trim()).filter(s =>
      s && !/^#|^[-* ]*\[[^\]]*\]\([^)]+\)$/u.test(s) && !claims.some(c => s.includes(c.text)));
    return [...claims.map(c => ({ id: f.path + "/" + c.id, text: c.text, revision:f.revision,
      sources:c.sources.filter(s => s.kind === "paragraph") })),
      ...body.map((text,i) => ({ id:f.path + "/" + i + "/" + hash(text), text, revision:f.revision, sources:[] }))];
  });
  return { projectId:data.project.id, chapters, notes };
}

function split(book: Book) {
  return book.chapters.flatMap((d,order) => d.lines.flatMap((line,i) => {
    const chunks: string[] = [];
    for (const sentence of line.match(/[^。！？.!?]+[。！？.!?]*|[。！？.!?]+/gu) ?? []) {
      for (const part of sentence.match(/.{1,480}/gsu) ?? []) {
        if (chunks.length && [...chunks.at(-1)!].length + [...part].length <= 480) chunks[chunks.length-1] += part;
        else chunks.push(part);
      }
    }
    return chunks.flatMap((text,chunk) => !text.trim() ? [] : [{
      documentId:d.id, order, revision:d.revision, paragraph:i+1, chunk, text, fingerprint:hash(text)
    }]);
  }));
}
type Block = ReturnType<typeof split>[number];
const position = (p: Block) => JSON.stringify([p.documentId,p.paragraph,p.chunk]);
const location = (p: Block) => JSON.stringify([p.documentId,normalize(p.text)]);
function cosine(a: number[], b: number[]) {
  let ab = 0, aa = 0, bb = 0;
  for (let i=0;i<a.length;i++) { ab+=a[i]*b[i]; aa+=a[i]**2; bb+=b[i]**2; }
  return ab / (Math.sqrt(aa*bb) || 1);
}
function distribution(blocks: Block[], score: (p: Block) => number) {
  const groups = new Map<string, Block[]>();
  for (const p of blocks) {
    if (!groups.has(p.documentId)) groups.set(p.documentId,[]);
    groups.get(p.documentId)!.push(p);
  }
  return [...groups].map(([documentId,items]) => {
    const scores = items.map(score);
    const best = scores.reduce((a,s,i) => s > scores[a] ? i : a,0);
    const weak = scores.filter(s => s >= 0.4 && s < 0.75).length;
    return { documentId, top:items[best], peak:scores[best], weak, density:weak/items.length,
      histogram:[-1,0.25,0.4,0.55,0.75].map((lo,i) => scores.filter(s => s >= lo && s < [0.25,0.4,0.55,0.75,2][i]).length/items.length) };
  });
}

// Experimental only. Keep old and new reference positions separate, never write to Memory.
export class MemoryExperiment {
  private cache = new Map<string,number[]>();
  private generation = 0;
  private namespace = "";
  private dimension = 0;
  constructor(private readonly embedding: Embedding) {}

  async compare(before: Book, after: Book, signal: AbortSignal) {
    if (before.projectId !== after.projectId) throw new Error("项目不一致");
    const generation = ++this.generation;
    const namespace = JSON.stringify([after.projectId,strategy,this.embedding.model]);
    const old = split(before), current = split(after);
    const texts = [...new Set([...old,...current,...after.notes].map(p => p.text.normalize("NFC")))];
    const vectors = new Map<string,number[]>();
    for (const text of texts) {
      const prior = namespace === this.namespace && this.cache.get(hash(text));
      if (prior) vectors.set(hash(text),prior);
    }
    const missing = texts.filter(t => !vectors.has(hash(t)));
    const response = missing.length ? await this.embedding.embed(missing,signal) : [];
    signal.throwIfAborted();
    if (generation !== this.generation) throw new Error("索引版本已变化");
    const dimension = namespace === this.namespace && this.dimension || response[0]?.length || 0;
    if (missing.length !== response.length || response.some(v => !v.length || v.length !== dimension || !v.every(Number.isFinite))) {
      throw new Error("向量维度或数量不一致");
    }
    missing.forEach((t,i) => vectors.set(hash(t),response[i]));
    const vector = (t:string) => vectors.get(hash(t.normalize("NFC")))!;
    const remaining = new Map<string,Map<string,Block>>();
    for (const p of current) {
      if (!remaining.has(location(p))) remaining.set(location(p),new Map());
      remaining.get(location(p))!.set(position(p),p);
    }
    const lost: Block[] = [], moved: Block[] = [], reordered: Block[] = [];
    const unmatched: Block[] = [];
    // Reserve unchanged locations before assigning moves. An identical later
    // paragraph must not silently take over an edited direct source.
    for (const p of old) {
      const group = remaining.get(location(p));
      const found = group?.get(position(p));
      if (!found) { unmatched.push(p); continue; }
      group!.delete(position(p));
      if (found.order !== p.order) reordered.push(found);
    }
    for (const p of unmatched) {
      const group = remaining.get(location(p));
      const found = group?.values().next().value;
      if (!found) lost.push(p);
      else {
        group!.delete(position(found));
        if (found.order !== p.order) reordered.push(found);
        else moved.push(found);
      }
    }
    const added = [...remaining.values()].flatMap(group=>[...group.values()]);
    const changed = [...added,...lost];
    const candidates = after.notes.map(note => {
      // Evaluate the same current claim against both editions, even if the note itself changed.
      const scores = new Map<string,number>();
      const query = vector(note.text);
      const score = (p: Block) => {
        if (!scores.has(p.fingerprint)) scores.set(p.fingerprint,cosine(query,vector(p.text)));
        return scores.get(p.fingerprint)!;
      };
      const rank = (items: Block[]) => items.map(p => ({ ...p, score:score(p) })).sort((a,b) => b.score-a.score);
      const prior = distribution(old,score), next = distribution(current,score);
      const sources = old.filter(p => note.sources.some(s => s.documentId === p.documentId && s.paragraph === p.paragraph));
      const sourceKey = (p:Block)=>JSON.stringify([p.documentId,p.paragraph]);
      const broken = new Set(sources.filter(p=>lost.includes(p)).map(sourceKey));
      const direct = broken.size>0;
      const support = new Set(sources.map(sourceKey)).size - broken.size;
      const oldHit = rank(lost)[0], newHit = rank(added)[0];
      const local = rank(changed)[0]?.score ?? 0;
      const delta = Math.abs((oldHit?.score ?? 0)-(newHit?.score ?? 0));
      const negate = (text: string) => /不|没|未|并非|从未/u.test(text);
      const polarity = !!oldHit && !!newHit && negate(oldHit.text) !== negate(newHit.text);
      const time = !!newHit && /才|第一次|此前|直到|后来|原来|终于/u.test(newHit.text);
      const spread = next.filter(n => {
        const previous = prior.find(p => p.documentId === n.documentId);
        return n.weak > (previous?.weak ?? 0) && n.density > (previous?.density ?? 0);
      }).length;
      const anchor = rank(old)[0];
      // A previously associated scene elsewhere in the book can connect a new,
      // indirect disclosure to the claim. Do not give unrelated old hits a free boost.
      const distant = newHit && prior.filter(p=>p.documentId!==newHit.documentId)
        .sort((a,b)=>b.peak-a.peak)[0];
      // Score the connection between the *two passages*, not the fidelity of
      // the old note alone. A verbatim note adds no independent information.
      const passageMatch = distant && newHit ? cosine(vector(distant.top.text),vector(newHit.text)) : 0;
      const bridge = distant && distant.peak>0.5 ? Math.max(0,passageMatch-local)*distant.peak : 0;
      const subject = oldHit && newHit && oldHit.text.match(/^[\p{L}]{1,4}(?=把|说|拿|在|从|向|去)/u)?.[0];
      const changedActor = !!subject && !newHit!.text.startsWith(subject);
      const relevant = local > 0.35 || !!anchor && anchor.score > 0.65;
      const reason = direct ? support ? "partial-loss" : "source-changed" :
        relevant && polarity ? "polarity" : relevant && time ? "time" : spread >= 3 ? "distributed" :
        relevant && changedActor ? "subject" : bridge>0 ? "cross-chapter" :
        changed.length ? "related-change" : reordered.length ? "order" : moved.length ? "relocated" : "none";
      const priority = Number(direct)*2 + local + (relevant && polarity ? 0.45 : 0) +
        (time ? 0.35*Math.max(0,local) : 0) + (spread>=3 ? Math.min(spread,5)*0.04 : 0) +
        bridge + (changedActor && relevant ? 0.15 : 0);
      return { id:note.id, revision:note.revision, direct, support, local, delta, priority, reason, spread,bridge,
        oldHit,newHit,anchor,prior,next, currentTop:rank(current).slice(0,5), oldTop:rank(old).slice(0,5) };
    });
    this.cache = vectors;
    this.namespace = namespace;
    this.dimension = dimension;
    return { snapshot:hash(JSON.stringify(after)), model:this.embedding.model, dimension, strategy, computed:missing.length,
      moved,reordered,candidates:candidates.sort((a,b) => b.priority-a.priority) };
  }
}
