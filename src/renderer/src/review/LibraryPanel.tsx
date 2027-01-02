import { useEffect, useRef, useState } from "react";
import type { Book, BookFields, Catalogue, Passage, Preview, SearchPage } from "../../../shared/library";
import "./library.css";

type Props = {
  projectId: string;
  busy: boolean;
  selected: Passage[];
  onReview(passages: Passage[]): void;
};

const locator = ({ id, version }: Book) => ({ id, version });
const key = (p: Passage) => p.book.version + ":" + p.paragraph;
const fields: Record<keyof BookFields, string> = { title: "书名", author: "作者", category: "类别", language: "语言" };

export function LibraryPanel({ projectId, busy, selected, onReview }: Props) {
  const [catalogue, setCatalogue] = useState<Catalogue>({ books: [], indexed: [], canIndex: false });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [activity, setActivity] = useState("");
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [ids, setIds] = useState<string[]>([]);
  const [page, setPage] = useState<SearchPage>();
  const [reading, setReading] = useState<Passage[]>([]);
  const [basket, setBasket] = useState(selected);
  const panel = useRef<HTMLElement>(null);
  const scroll = useRef(0);
  const epoch = useRef(0);
  const api = window.hobbes;

  async function run(label: string, action: (alive: () => boolean) => Promise<void>) {
    const id = ++epoch.current;
    const alive = () => epoch.current === id;
    setError("");
    setProgress(0);
    setActivity(label);
    try { await action(alive); }
    catch (e) {
      if (alive()) setError(label === "建立索引" ? "索引未完成，请检查向量服务。文字查找仍可用。" :
        e instanceof Error ? e.message.replace(/^.*?Error: /, "") : "操作失败，请重试。");
    } finally { if (alive()) setActivity(""); }
  }

  function cancel() {
    ++epoch.current;
    setActivity("");
    setPreview(null);
    void api.library(projectId, { action: "cancel" }).catch(() => undefined);
  }

  async function refresh(alive: () => boolean) {
    const next = await api.library(projectId, { action: "list" });
    if (!alive()) return;
    setCatalogue(next);
    setIds(prev => prev.filter(id => next.books.some(b => b.id === id)));
    setPage(undefined);
  }

  useEffect(() => {
    const unsubscribe = api.onLibraryProgress((owner, percent) => { if (owner === projectId) setProgress(percent); });
    void run("读取书目", refresh);
    const changed = () => void run("刷新语义服务",refresh);
    window.addEventListener("hobbes-model-changed",changed);
    return () => { window.removeEventListener("hobbes-model-changed",changed); unsubscribe(); cancel(); };
  }, [projectId]);

  const choose = (book?: Book) => run("准备预览", async alive => {
    const result = await api.library(projectId, { action: "preview", ...(book ? { replace: locator(book) } : {}) });
    if (!result || !alive()) return;
    if (book) result.fields = { title: book.title, language: book.language, author: book.author, category: book.category };
    setPreview(result);
  });

  const search = (offset = 0) => run("查找资料", async alive => {
    const input = { action: "search", query: query.trim(), ...(ids.length ? { ids } : {}), offset } as const;
    if (!offset) setPage(undefined);
    const apply = (result: SearchPage) => {
      if (alive()) setPage(prev => offset && prev ? { ...result, hits: [...prev.hits.slice(0, offset), ...result.hits] } : result);
    };
    const text = await api.library(projectId, { ...input, semantic: false });
    apply(text);
    if (alive() && catalogue.indexed.some(id => !ids.length || ids.includes(id))) {
      setActivity("补充语义结果");
      apply(await api.library(projectId, { ...input, semantic: true }));
    }
  });

  const open = (book: Book, paragraph: number) => run("读取原文", async alive => {
    if (!reading.length) scroll.current = panel.current!.scrollTop;
    const items = await api.library(projectId, { action: "read", ...locator(book), paragraph, length: 5 });
    if (alive()) {
      setReading(items);
      panel.current!.scrollTop = 0;
    }
  });

  const first = reading[0], last = reading.at(-1);
  const stale = basket.some(p => !catalogue.books.some(b => b.version === p.book.version));
  return <section className="library-panel quiet-panel" ref={panel}>
    <div className="library-semantic">
      <label><input type="checkbox" role="switch" checked={!!catalogue.enabled}
        disabled={!catalogue.provider || !!activity && !catalogue.enabled}
        onChange={event=>{
          const enabled = event.target.checked;
          if (enabled && !window.confirm("为本项目开启语义索引？检索词、手动建索引的资料及巡航中用于复核的正文与项目记忆将发送至 " + catalogue.service + "，可能产生费用。")) return;
          void run("切换语义索引",async alive=>{
            const next = await api.library(projectId,{action:"semantic",enabled,provider:catalogue.provider});
            if (alive()) { setCatalogue(next); setPage(undefined); }
          });
        }}/>本项目语义索引</label>
      {catalogue.enabled&&catalogue.provider&&<label><input type="checkbox" role="switch" checked={!!catalogue.chatEnabled}
        onChange={event=>{
          const enabled=event.target.checked;
          if(enabled&&!window.confirm("允许对话语义检索？主动查找时，检索词、历史消息和摘要片段会发送至 "+catalogue.service+"，可能产生费用。"))return;
          void run("切换对话检索",async alive=>{
            const next=await api.library(projectId,{action:"chatSemantic",provider:catalogue.provider!,enabled});
            if(alive())setCatalogue(next);
          });
        }}/>允许对话语义检索</label>}
      <small>{catalogue.service ?? "在“模型与隐私”中配置并验证通义千问，或配置专用向量服务。"}</small>
    </div>
    {activity && <div role="status">{activity}… {progress > 0 && progress + "%"}
      <button className="secondary" onClick={cancel}>取消</button></div>}
    {error && <p role="alert" className="error">{error}</p>}
    <fieldset disabled={Boolean(activity)}>
      {preview ? <div className="library-preview">
        {Object.entries(fields).map(([field, label]) => <label key={field}>{label}
          <input value={preview.fields[field as keyof BookFields]} onChange={e => setPreview({ ...preview, fields: { ...preview.fields, [field]: e.target.value } })} />
        </label>)}
        <small>{preview.words} 字 · 开头预览</small><p>{preview.opening}</p>
        <button disabled={!preview.fields.title.trim() || !preview.fields.category.trim() || !preview.fields.language.trim()} onClick={() => void run("保存资料", async alive => {
          await api.library(projectId, { action: "confirm", token: preview.token, fields: preview.fields });
          if (!alive()) return;
          setPreview(null);
          await refresh(alive);
        })}>确认导入</button><button className="secondary" onClick={cancel}>取消</button>
      </div> : first && last ? <>
        <button className="secondary" onClick={() => {
          setReading([]);
          requestAnimationFrame(() => { if (panel.current) panel.current.scrollTop = scroll.current; });
        }}>‹ 返回资料</button>
        <h3>{first.book.title}</h3><small>{first.book.author} · 共 {first.book.count} 段</small>
        <div><button className="secondary" disabled={first.paragraph <= 1} onClick={() => void open(first.book, Math.max(1, first.paragraph - 5))}>向前读</button></div>
        {reading.map(p => <label className="library-passage" key={key(p)}>
          <input type="checkbox" checked={basket.some(x => key(x) === key(p))}
            onChange={e => setBasket(e.target.checked ? [...basket, p] : basket.filter(x => key(x) !== key(p)))} />
          <small>第 {p.paragraph} 段</small><p>{p.text}</p>
        </label>)}
        <button className="secondary" disabled={last.paragraph >= last.book.count} onClick={() => void open(last.book, last.paragraph + 1)}>继续读</button>
      </> : <>
        <form onSubmit={e => { e.preventDefault(); if (query.trim()) void search(); }}>
          <input type="search" aria-label="搜索资料" placeholder="人名、原句或描述" maxLength={500} value={query}
            onChange={e => { setQuery(e.target.value); setPage(undefined); }} />
          <button disabled={!query.trim() || !catalogue.books.length}>搜索</button>
        </form>
        <small>{catalogue.indexed.length ? "已建索引的资料会补充语义结果，查询将发送给向量服务。" : "当前只做文字查找"}</small>
        <details open={!page}><summary>资料范围 · {ids.length ? "已选 " + ids.length + " 本" : "全部 " + catalogue.books.length + " 本"}</summary>
          <button className="secondary" onClick={() => void choose()}>导入文学资料</button>
          <small>TXT、Markdown、DOCX · 仅本项目可用</small>
          {catalogue.books.map(b => <article key={b.id}>
            <label><input type="checkbox" checked={ids.includes(b.id)} onChange={e => {
              setIds(e.target.checked ? [...ids, b.id] : ids.filter(id => id !== b.id));
              setPage(undefined);
            }} />{b.title}</label>
            <small>{b.author || "佚名"} · {b.language} · {b.category} · {b.words} 字 · 版本 {b.version.slice(0, 8)}</small>
            <button className="secondary" onClick={() => void open(b, 1)}>查看</button>
            <button className="secondary" onClick={() => void choose(b)}>更新版本</button>
            <button className="secondary" onClick={() => {
              if (window.confirm("从本项目移除《" + b.title + "》？历史评稿会保留原引文。")) void run("移除资料", async alive => {
                await api.library(projectId, { action: "remove", ...locator(b) });
                await refresh(alive);
              });
            }}>移除</button>
            {catalogue.indexed.includes(b.id) ? <small>已建语义索引</small> : catalogue.canIndex && <button className="secondary" onClick={() => {
              if (window.confirm("分批将本书文本发送至已配置的向量服务以建立语义索引？可能产生费用。")) void run("建立索引", async alive => {
                await api.library(projectId, { action: "index", ...locator(b) });
                await refresh(alive);
              });
            }}>建立语义索引</button>}
          </article>)}
        </details>
        {page?.degraded && <p>语义服务暂时不可用，保留文字结果。</p>}
        {page && !page.hits.length && !activity && <p>没有找到匹配的段落。</p>}
        {page?.hits.map(({ book, paragraph, snippet, match }) => <article key={book.version + paragraph}>
          <b>{book.title}</b><small>{book.author || "佚名"} · 第 {paragraph} 段 · {match === "text" ? "文字" : "语义线索"}</small>
          <p>{snippet}</p><button className="secondary" onClick={() => void open(book, Math.max(1, paragraph - 1))}>展开原文</button>
        </article>)}
        {page?.next && <button className="secondary" onClick={() => void search(page.next)}>更多结果</button>}
      </>}
    </fieldset>
    {!preview && basket.length > 0 && <footer>
      {stale && <p className="error">资料已变动，请移除旧选段后重选。</p>}
      {basket.length > 12 && <p>一次最多带入 12 段。</p>}
      <details><summary>已选 {basket.length} 段</summary>{basket.map(p => <div key={key(p)}>
        {p.book.title} · 第 {p.paragraph} 段 · {p.book.version.slice(0, 8)}
        <button className="secondary" onClick={() => setBasket(basket.filter(x => x !== p))}>移除</button>
      </div>)}</details>
      <button disabled={busy || stale || Boolean(activity) || basket.length > 12} onClick={() => onReview(basket)}>带去评稿</button>
    </footer>}
  </section>;
}
