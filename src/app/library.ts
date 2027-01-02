import { diffArrays } from "diff";
import type { JsonObject } from "../shared/json";
import { createHash, randomUUID } from "node:crypto";
import { basename, extname } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { getDocumentText } from "../domain/document";
import { countManuscriptWords } from "../domain/wordCount";
import { bookSchema, type Book, type BookFields, type Catalogue, type Passage, type Preview, type SearchPage, type libraryRead, type librarySearch } from "../shared/library";
import type { Embedding } from "./embedding";
import { parseManuscript } from "./manuscriptImport";

type Locator = Pick<Book, "id" | "version">;
type Progress = (percent: number) => void;
type Draft = { preview: Preview; paragraphs: string[]; fingerprint: string };
const stale = "资料已更新或移除，请重新选择。";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const same = (a: Locator, b: Locator) => a.id === b.id && a.version === b.version;

export async function prepareBook(name: string, bytes: Buffer, signal: AbortSignal, progress: Progress): Promise<Draft> {
  signal.throwIfAborted();
  let text: string;
  if (/\.txt$/i.test(name)) {
    try { text = new TextDecoder("utf8", { fatal: true }).decode(bytes); }
    catch { throw new Error("请用 UTF-8 编码保存 TXT 文件。"); }
  } else {
    text = getDocumentText((await parseManuscript(name, bytes)).single);
  }
  const paragraphs: string[] = [];
  let words = 0;
  let checkpoint = 0;
  // Keep unusually long lines readable and addressable without cutting a surrogate pair.
  for (const match of text.matchAll(/[^\r\n]{1,1600}/gu)) {
    const part = match[0];
    if (part.trim()) {
      paragraphs.push(part);
      words += countManuscriptWords(part);
    }
    if (match.index >= checkpoint) {
      progress(Math.floor(100 * match.index / text.length));
      await setImmediate();
      signal.throwIfAborted();
      checkpoint = match.index + 32768;
    }
  }
  if (!paragraphs.length) throw new Error("文件中没有可导入的文字。");
  progress(100);
  return {
    paragraphs, fingerprint: hash(JSON.stringify(paragraphs)),
    preview: {
      token: randomUUID(), words, opening: paragraphs.slice(0, 5).join("\n").slice(0, 400),
      fields: { title: basename(name, extname(name)), author: "", category: "文学作品", language: /\p{Script=Han}/u.test(text.slice(0, 1024)) ? "中文" : "未标明" }
    }
  };
}

const rows = `FROM library_books b JOIN projects p ON p.id=b.project_id
  LEFT JOIN library_vectors v ON v.book_id=b.id AND v.version=b.version
  WHERE p.deleted_at IS NULL AND p.id=?`;

export class Library {
  private readonly jobs = new Map<string,AbortController>();
  constructor(private readonly db: DatabaseSync, private embedding?: Embedding,
    readonly diagnose?: (project:string,kind:string,summary:string,detail:JsonObject,level?:"warning"|"error")=>void) {}

  setEmbedding(service?:Embedding) {
    for (const job of this.jobs.values()) job.abort();
    this.jobs.clear();
    this.embedding = service;
  }

  cancelProject(projectId:string,clearQueue=false) {
    this.jobs.get(projectId)?.abort();
    this.jobs.delete(projectId);
    if (clearQueue) this.db.prepare("UPDATE semantic_settings SET pending=NULL WHERE project_id=?").run(projectId);
  }

  setSemantic(projectId:string, enabled:boolean, provider?:string):Catalogue {
    if (!this.db.prepare("SELECT 1 FROM projects WHERE id=? AND deleted_at IS NULL").get(projectId)) throw new Error(stale);
    if (enabled) {
      if (!this.embedding || this.embedding.model!==provider) throw new Error("向量服务已变化，请重新确认。");
      this.db.prepare("INSERT OR REPLACE INTO semantic_settings(project_id,provider) VALUES (?,?)").run(projectId,provider);
    } else this.db.prepare("DELETE FROM semantic_settings WHERE project_id=?").run(projectId);
    this.cancelProject(projectId);
    return this.list(projectId);
  }

  setChatSemantic(projectId:string,enabled:boolean,provider:string){
    if(!this.semanticService(projectId)||provider!==this.embedding?.model)throw Error("语义服务已变化。");
    this.db.prepare("UPDATE semantic_settings SET chat=? WHERE project_id=? AND provider=?").run(+enabled,projectId,provider);
    this.cancelProject(projectId);
    return this.list(projectId);
  }

  chatService(projectId:string){
    if(this.db.prepare("SELECT 1 FROM semantic_settings WHERE project_id=? AND chat=1").get(projectId))
      return this.semanticService(projectId);
  }

  semanticService(projectId:string) {
    const service = this.embedding;
    if (!service || !this.db.prepare(`SELECT 1 FROM semantic_settings s JOIN projects p ON p.id=s.project_id
      WHERE p.id=? AND p.deleted_at IS NULL AND s.provider=?`).get(projectId,service.model)) return;
    let job = this.jobs.get(projectId);
    if (!job) this.jobs.set(projectId,job=new AbortController());
    return {service,signal:job.signal};
  }

  list(projectId: string): Catalogue {
    const found = this.db.prepare("SELECT b.metadata, v.model " + rows + " ORDER BY b.rowid").all(projectId);
    const books = found.map(row => bookSchema.parse(JSON.parse(String(row.metadata))));
    const enabled = !!this.semanticService(projectId);
    const indexed = books.filter((_, i) => enabled && found[i].model === this.embedding?.model).map(b => b.id);
    return { books, indexed, canIndex: enabled,enabled,...(enabled&&this.chatService(projectId)?{chatEnabled:true}:{}),provider:this.embedding?.model,service:this.embedding?.label ?? this.embedding?.model };
  }

  confirm(projectId: string, draft: Draft, fields: BookFields, replace?: Locator): Book {
    const active = this.list(projectId).books;
    const previous = replace && active.find(b => same(b, replace));
    if (replace && !previous) throw new Error(stale);
    const book = bookSchema.parse({
      ...fields, id: replace?.id ?? randomUUID(), version: randomUUID(),
      revision: (previous?.revision ?? 0) + 1,
      words: draft.preview.words, fingerprint: draft.fingerprint, count: draft.paragraphs.length
    });
    if (active.some(b => b.fingerprint === book.fingerprint)) throw new Error("这本资料已经导入。");
    let retained:string|null=null;
    if(previous){
      const old=this.db.prepare("SELECT modified_at,paragraph_times FROM library_books WHERE project_id=? AND id=?").get(projectId,previous.id)!;
      const times=JSON.parse(String(old.paragraph_times??"{}"));
      const pieces=diffArrays(this.paragraphs(projectId,previous),draft.paragraphs,{maxEditLength:2000,timeout:80});
      if(pieces){
        let from=1,to=1;
        const unchanged:Record<number,string|null>={};
        for(const piece of pieces){
          if(!piece.added&&!piece.removed)for(let i=0;i<piece.count;i++)
            unchanged[to+i]=Object.hasOwn(times,from+i)?times[from+i]:old.modified_at;
          if(!piece.added)from+=piece.count;
          if(!piece.removed)to+=piece.count;
        }
        retained=JSON.stringify(unchanged);
      }
    }
    const values = [book.version, book.fingerprint, JSON.stringify(book), JSON.stringify(draft.paragraphs)];
    this.db.exec("SAVEPOINT import_library_book");
    try {
      const result = replace
        ? this.db.prepare("UPDATE library_books SET version=?,fingerprint=?,metadata=?,paragraphs=?,paragraph_times=? WHERE id=? AND project_id=? AND version=?")
          .run(...values, retained,replace.id, projectId, replace.version)
        : this.db.prepare(`INSERT INTO library_books(version,fingerprint,metadata,paragraphs,id,project_id)
          SELECT ?,?,?,?,?,id FROM projects WHERE id=? AND deleted_at IS NULL`).run(...values, book.id, projectId);
      if (!result.changes) throw new Error(stale);
      if (replace) this.db.prepare("DELETE FROM library_vectors WHERE book_id=?").run(book.id);
      this.db.exec("RELEASE import_library_book");
      return book;
    } catch (error) {
      this.db.exec("ROLLBACK TO import_library_book; RELEASE import_library_book");
      throw error;
    }
  }

  remove(projectId: string, book: Locator): void {
    this.ensure(projectId, book);
    this.db.prepare("DELETE FROM library_books WHERE project_id=? AND id=? AND version=?").run(projectId, book.id, book.version);
  }

  private ensure(projectId: string, locator: Locator): Book {
    const book = this.list(projectId).books.find(b => same(b, locator));
    if (!book) throw new Error(stale);
    return book;
  }

  private paragraphs(projectId: string, book: Book): string[] {
    const row = this.db.prepare("SELECT b.paragraphs " + rows + " AND b.id=? AND b.version=?").get(projectId, book.id, book.version);
    if (!row || hash(String(row.paragraphs)) !== book.fingerprint) throw new Error(stale);
    return JSON.parse(String(row.paragraphs));
  }

  read(projectId: string, input: z.infer<typeof libraryRead>): Passage[] {
    const book = this.ensure(projectId, input);
    const start = input.paragraph - 1;
    if (start >= book.count) throw new Error("段号超出范围。");
    const items = this.paragraphs(projectId, book).slice(start, start + (input.length ?? 1))
      .map((text, i) => ({ book, paragraph: start + i + 1, text, fingerprint: hash(text) }));
    this.diagnose?.(projectId,"library.read","文学库回读",{
      bookId:book.id,version:book.version,paragraph:input.paragraph,count:items.length
    });
    return items;
  }

  verify(projectId: string, passage: Passage): Passage {
    const [current] = this.read(projectId, { ...passage.book, paragraph: passage.paragraph });
    if (current.text !== passage.text || current.fingerprint !== passage.fingerprint) throw new Error(stale);
    return current;
  }

  async index(projectId: string, locator: Locator, signal: AbortSignal, progress: Progress): Promise<void> {
    const access = this.semanticService(projectId);
    if (!access) throw new Error("语义索引未启用。");
    signal = AbortSignal.any([signal,access.signal]);
    const book = this.ensure(projectId, locator);
    const paragraphs = this.paragraphs(projectId, book);
    const batches: Buffer[] = [];
    let size = 0;
    for (let start = 0; start < paragraphs.length; start += 16) {
      signal.throwIfAborted();
      this.ensure(projectId, book);
      const batch = paragraphs.slice(start, start + 16);
      const started = Date.now();
      const vectors = await access.service.embed(batch, signal);
      this.diagnose?.(projectId,"library.index","文学库向量批次",{
        bookId:book.id, version:book.version, start, count:batch.length, total:paragraphs.length,
        model:access.service.model, dimensions:vectors[0]?.length ?? 0, durationMs:Date.now()-started
      });
      signal.throwIfAborted();
      size ||= vectors[0]?.length;
      if (!size || vectors.length !== batch.length || vectors.some(v => v.length !== size)) throw new Error("语义索引返回不完整。");
      batches.push(Buffer.from(Float32Array.from(vectors.flatMap(normalize)).buffer));
      progress(Math.round(100 * (start + batch.length) / paragraphs.length));
      await setImmediate();
    }
    signal.throwIfAborted();
    this.ensure(projectId, book);
    this.db.prepare("INSERT OR REPLACE INTO library_vectors(book_id,version,model,vectors) VALUES (?,?,?,?)")
      .run(book.id, book.version, access.service.model, Buffer.concat(batches));
  }

  async search(projectId: string, input: z.infer<typeof librarySearch>, signal: AbortSignal, semantic: boolean, allowed?: Book[]): Promise<SearchPage> {
    const started = Date.now();
    const { books, indexed } = this.list(projectId);
    const selected = books.filter(b => (!allowed || allowed.some(a => same(a, b))) && (!input.ids || input.ids.includes(b.id)));
    if (input.ids?.some(id => !selected.some(b => b.id === id))) throw new Error(stale);
    const query = input.query.toLowerCase();
    const hits: SearchPage["hits"] = [];
    const ranked: { score: number; hit: SearchPage["hits"][number] }[] = [];
    let vector: number[] | undefined;
    let degraded = false;
    signal.throwIfAborted();
    const access = semantic && this.semanticService(projectId);
    if (query && access && selected.some(b => indexed.includes(b.id))) {
      try {
        vector = normalize((await access.service.embed([input.query], AbortSignal.any([signal,access.signal])))[0]);
        access.signal.throwIfAborted();
      } catch { vector = undefined; degraded = true; }
    }
    const offset = input.offset ?? 0;
    for (const book of selected) {
      signal.throwIfAborted();
      if (!query) {
        hits.push({ book, paragraph: 1, snippet: "目录 · 从第 1 段开始阅读", match: "text" });
        continue;
      }
      const paragraphs = this.paragraphs(projectId, book);
      let data: Float32Array | undefined;
      if (vector && indexed.includes(book.id)) {
        const raw = this.db.prepare("SELECT v.vectors " + rows + " AND b.id=? AND b.version=? AND v.model=?")
          .get(projectId, book.id, book.version, this.embedding!.model)?.vectors;
        if (raw instanceof Uint8Array && raw.length === vector.length * paragraphs.length * 4) data = new Float32Array(Uint8Array.from(raw).buffer);
        else degraded = true;
      }
      for (const [i, text] of paragraphs.entries()) {
        if (i % 512 === 0) { await setImmediate(); signal.throwIfAborted(); }
        const at = text.toLowerCase().indexOf(query);
        if (at >= 0) {
          const start = Math.max(at - 48, 0);
          hits.push({ book, paragraph: i + 1, snippet: text.slice(start, start + 180), match: "text" });
        } else if (data && vector) {
          let score = 0;
          for (let j = 0; j < vector.length; j++) score += vector[j] * data[i * vector.length + j];
          // A weak nearest neighbour can be unrelated. Calibrated on the bilingual fixture.
          if (score >= 0.25 && Number.isFinite(score)) ranked.push({ score, hit: { book, paragraph: i + 1, snippet: text.slice(0, 180), match: "semantic" } });
        }
      }
    }
    const current = this.list(projectId).books;
    if (selected.some(b => !current.some(c => same(b, c)))) throw new Error(stale);
    if (access && !access.signal.aborted) for (const item of ranked.sort((a, b) => b.score - a.score).slice(0, 25)) hits.push(item.hit);
    this.diagnose?.(projectId,"library.search",degraded ? "向量检索降级" : "文学库检索",{
      caller:allowed ? "agent" : "author", selected:selected.length, queryChars:query.length,
      semantic, embedded:!!vector, degraded, offset, total:hits.length, durationMs:Date.now()-started,
      candidates:ranked.length, results:hits.slice(offset,offset+5).map(hit=>({
        bookId:hit.book.id,version:hit.book.version,paragraph:hit.paragraph,match:hit.match,
        score:ranked.find(item=>item.hit===hit)?.score ?? null
      }))
    },degraded ? "warning" : undefined);
    return { hits: hits.slice(offset, offset + 5), ...(offset + 5 < hits.length ? { next: offset + 5 } : {}), ...(degraded ? { degraded } : {}) };
  }
}

function normalize(values: number[]): number[] {
  const length = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(length) || length === 0) throw new Error("语义向量无效。");
  return values.map(n => n / length);
}
