import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configuredEmbedding } from "../src/app/embedding";
import { Library, prepareBook } from "../src/app/library";
import { RuntimeReviewService } from "../src/app/runtimeReview";
import { SqliteStore } from "../src/storage/SqliteStore";
import { AgentRuntime, FakeProvider, MemoryExecutionJournal, createProjectContextContributors, createProjectReadTools, createStoreProjectReader, toolCallEvents } from "../src/runtime";
import { reviewContextContributor } from "../src/runtime/reviewTask";
import type { ProviderEvent } from "../src/runtime/types";

const signal = new AbortController().signal;
const french = "La fenêtre tremble.\nUn verre tinte.\nNora ne vient plus.";
const chinese = "第一盏灯亮了。\nNora 没回来。";
const draft = (text: string, name = "门铃.txt") => prepareBook(name, Buffer.from(text), signal, () => {});
let store: SqliteStore;
let library: Library;
let projectId: string;
beforeEach(() => {
  store = new SqliteStore(":memory:");
  const project = store.createProject({ template: "single", projectTitle: "稿件" });
  projectId = project.project.id;
  const document = project.documents[0];
  store.saveDocument(document.id, { schemaVersion: 1, value: { type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: "她又摆了两副碗筷。" }] }
  ] } }, document.revision);
  library = new Library(store.db);
});
afterEach(() => store.close());

async function add(text = french, name = "窗.txt") {
  const source = await draft(text, name);
  return library.confirm(projectId, source, source.preview.fields);
}

it("scopes hits and continuous reading to active books, retaining no drafts or duplicate imports", async () => {
  const a = await add();
  const b = await add(chinese, "灯.md");
  const other = store.createProject({ template: "single", projectTitle: "隔离" }).project.id;
  const search = (query: string, ids?: string[]) => library.search(projectId, { query, ids }, signal, false);
  expect((await search("nora")).hits.map(h => h.book.id)).toEqual([a.id, b.id]);
  expect((await search("Nora", [a.id])).hits[0].paragraph).toBe(3);
  expect((await search("卫星")).hits).toEqual([]);
  expect((await library.search(other, { query: "Nora" }, signal, false)).hits).toEqual([]);
  expect(() => library.read(other, { ...a, paragraph: 1 })).toThrow();
  expect(library.read(projectId, { ...a, paragraph: 1, length: 3 }).map(p => p.text).join("\n")).toBe(french);
  await expect(add()).rejects.toThrow("已经导入");
  const abort = new AbortController();
  await expect(prepareBook("long.txt", Buffer.from(chinese.repeat(20000)), abort.signal, () => abort.abort())).rejects.toThrow();
  await expect(prepareBook("bad.txt", Buffer.from([255]), signal, () => {})).rejects.toThrow("UTF-8");
  expect(library.list(projectId).books).toHaveLength(2);
  expect(store.listProjects()).toHaveLength(2);
  store.trashProject(projectId);
  expect(library.list(projectId).books).toHaveLength(0);
  store.restoreProject(projectId);
  expect(library.list(projectId).books).toHaveLength(2);
  store.trashProject(projectId);
  store.deleteProject(projectId);
  expect(store.db.prepare("SELECT * FROM library_books").all()).toEqual([]);
});

it("paginates a long text, handles version changes and rejects tampered passages", async () => {
  const a = await add(("茶杯。".repeat(600) + "\n").repeat(100));
  const first = await library.search(projectId, { query: "茶杯" }, signal, false);
  expect(first.next).toBe(5);
  expect((await library.search(projectId, { query: "茶杯", offset: first.next }, signal, false)).hits[0].paragraph).toBe(6);
  const [old] = library.read(projectId, { ...a, paragraph: 1 });
  expect(() => library.verify(projectId, { ...old, text: "假的摘录" })).toThrow();
  const change = await draft(chinese);
  const b = library.confirm(projectId, change, change.preview.fields, a);
  expect(() => library.verify(projectId, old)).toThrow("重新选择");
  expect(b.version).not.toBe(a.version);
  expect(b.revision).toBe(a.revision + 1);
  expect((await library.search(projectId, { query: "Nora" }, signal, false, [a])).hits).toEqual([]);
  library.remove(projectId, b);
  expect((await library.search(projectId, { query: "Nora" }, signal, false)).hits).toEqual([]);
});

it("merges synthetic semantic candidates, degrades to text, cancels and invalidates stale indexing", async () => {
  const embed = vi.fn(async (texts: string[]) => texts.map(t => /tinte|声音/.test(t) ? [1, 0] : [0, 1]));
  library = new Library(store.db, { model: "synthetic", embed });
  const a = await add();
  expect(library.list(projectId).enabled).toBe(false);
  await expect(library.index(projectId,a,signal,()=>{})).rejects.toThrow("未启用");
  library.setSemantic(projectId,true,"synthetic");
  const query = "通过声音表现人物的缺席";
  expect((await library.search(projectId, { query }, signal, true)).hits).toEqual([]);
  expect(embed).not.toHaveBeenCalled();
  const abort = new AbortController();
  await expect(library.index(projectId, a, abort.signal, () => abort.abort())).rejects.toThrow();
  expect(library.list(projectId).indexed).toEqual([]);
  await library.index(projectId, a, signal, () => {});
  const page = await library.search(projectId, { query }, signal, true);
  expect(page.hits[0]).toMatchObject({ paragraph: 2, match: "semantic" });
  expect((await library.search(projectId, { query: "tinte" }, signal, true)).hits).toHaveLength(1);
  embed.mockRejectedValueOnce(new Error("offline"));
  expect(await library.search(projectId, { query: "tinte" }, signal, true)).toMatchObject({ degraded: true, hits: [{ paragraph: 2 }] });
  await expect(library.index(projectId, a, signal, () => library.remove(projectId, a))).rejects.toThrow("重新选择");
  expect(store.db.prepare("SELECT * FROM library_vectors").all()).toEqual([]);
});

it("persists opt-in per project and stops in-flight embedding without losing text lookup",async()=>{
  const other = store.createProject({ template:"single",projectTitle:"另一本" }).project.id;
  let request: AbortSignal | undefined;
  const service = {model:"local",embed:async(texts:string[],signal:AbortSignal)=>{
    request = signal;
    return texts.map(()=>[1,0]);
  }};
  library = new Library(store.db,service);
  const a = await add();
  library.setSemantic(projectId,true,service.model);
  expect(new Library(store.db,service).list(projectId).enabled).toBe(true);
  expect(library.list(other).enabled).toBe(false);
  const job = library.index(projectId,a,signal,()=>{});
  library.setSemantic(projectId,false);
  expect(request?.aborted).toBe(true);
  await expect(job).rejects.toThrow();
  expect((await library.search(projectId,{query:"tinte"},signal,true)).hits[0].match).toBe("text");
  expect(library.list(projectId).indexed).toEqual([]);
  expect(()=>library.setSemantic(projectId,true,"stale")).toThrow();
});

function setup(responses: ProviderEvent[][]) {
  const reader = createStoreProjectReader(store);
  const provider = new FakeProvider(responses);
  const runtime = new AgentRuntime({
    provider, tools: createProjectReadTools(reader),
    contextContributors: [...createProjectContextContributors(reader), reviewContextContributor],
    executionJournal: new MemoryExecutionJournal()
  });
  return { provider, service: new RuntimeReviewService(store, runtime, undefined, library) };
}

const manuscript = () => toolCallEvents("m", "read_full_manuscript", {});
const plain = () => toolCallEvents("plain", "present_review", { title: "再读", content: "碗筷代替了人的位置。" });
const external = ({ id, version }: { id: string; version: string }, quote = "Un verre tinte.") => toolCallEvents("cite", "present_review", {
  title: "听见了什么", content: "餐具留下人的位置。声音也能做到这一点。[资料1]",
  citations: [{ id, version, paragraph: 2, quote, gloss: "杯子响了一声。",
    manuscript:{documentId:store.getProject(projectId).documents[0].id,paragraph:1,quote:"她又摆了两副碗筷。"} }]
});

it("shares the author's locator with the review tools and only saves verified quotes", async () => {
  const a = await add();
  await add(chinese, "未选书目.txt");
  const { provider, service } = setup([
    manuscript(), toolCallEvents("s", "search_library", { query: "tinte" }),
    toolCallEvents("r", "read_library", { id: a.id, version: a.version, paragraph: 2 }), external(a)
  ]);
  const report = await service.start({ projectId, scope: "full", focus: "碗筷是不是太直白" });
  expect(JSON.stringify(provider.requests[0])).not.toContain(a.id);
  expect(JSON.stringify(provider.requests)).not.toContain("未选书目");
  expect(JSON.stringify(provider.requests[3])).toContain(library.read(projectId, { ...a, paragraph: 2 })[0].fingerprint);
  library.remove(projectId, a);
  expect(store.getReviewReport(projectId, report.sessionId)?.source.citations?.[0]).toMatchObject({
    text: "Un verre tinte.", paragraph: 2, book: { version: a.version }
  });
});

it("rejects snippets, altered quotes and inherited review citations", async () => {
  const a = await add();
  const { service, provider } = setup([
    manuscript(), toolCallEvents("s", "search_library", { query: "tinte" }), external(a), plain(),
    manuscript(), external(a, "Le verre tinte."), plain(),
    manuscript(), external(a),
    manuscript(), external(a), plain()
  ]);
  const input = { projectId, scope: "full" as const };
  const passages = library.read(projectId, { ...a, paragraph: 2 });
  expect((await service.start(input)).title).toBe("再读");
  expect((await service.start({ ...input, passages })).title).toBe("再读");
  const selected = await service.start({ ...input, passages });
  expect(selected.source.citations).toHaveLength(1);
  expect(JSON.stringify(provider.requests[7].messages)).toContain("Un verre tinte.");
  expect(JSON.stringify(provider.requests[7].messages)).not.toContain("Nora ne vient plus.");
  library.remove(projectId, a);
  const revision = await service.start({ ...input, revision: { reportId: selected.sessionId, feedback: "重读" } });
  expect(revision.title).toBe("再读");
  expect(provider.requests.at(-3)?.tools.map(t => t.name)).not.toContain("read_library");
  await expect(service.start({ ...input, passages })).rejects.toThrow("重新选择");
});

it.skipIf(process.env.HOBBES_EVALUATE_LIBRARY !== "1")("compares Chinese prompts with original French samples using the configured embedding", async () => {
  const model = configuredEmbedding();
  if (!model) throw new Error("Configure embeddings to run this evaluation");
  library = new Library(store.db, model);
  library.setSemantic(projectId,true,model.model);
  const a = await add([
    "Le jardinier rangea les graines de tomate dans une boîte.",
    "La cloche du vélo de son fils ne sonnait plus dans la cour. Elle tendait encore l'oreille, seule à la table.",
    "Dans sa chambre, elle gardait le casque rouge de l'enfant disparu.",
    "On annonçait une baisse du prix du pétrole.",
    "Les tableaux du musée seront vendus aux enchères."
  ].join("\n"));
  await library.index(projectId, a, signal, () => {});
  const query = "母亲通过熟悉声音的消失感受孩子的缺席";
  expect((await library.search(projectId, { query }, signal, false)).hits).toEqual([]);
  const semantic = await library.search(projectId, { query }, signal, true);
  expect(semantic.hits[0]?.paragraph).toBe(2);
  expect(library.read(projectId, { ...a, paragraph: semantic.hits[0].paragraph, length: 2 })[1].text.includes("casque")).toBe(true);
  const exact = await library.search(projectId, { query: "La cloche du vélo" }, signal, true);
  expect(exact.hits[0]).toMatchObject({ paragraph: 2, match: "text" });
  const absent = await library.search(projectId, { query: "卫星绕地球一圈需要多长时间" }, signal, true);
  expect(absent.hits).toEqual([]);
  console.info({ first: semantic.hits[0]?.paragraph, noAnswerCandidates: absent.hits.length });
  const second = await add([
    "Sur le quai, les derniers voyageurs se pressaient sous la pluie.",
    "Le marchand de fruits compta ses pièces et ferma boutique.",
    "Pour cacher sa peur, le capitaine sifflait une chanson en montant à bord.",
    "Les grues déchargeaient des caisses de pommes de terre.",
    "Un enfant montrait du doigt la fumée des cheminées."
  ].join("\n"), "港湾.txt");
  await library.index(projectId, second, signal, () => {});
  const unseen = await library.search(projectId, { query: "船长用什么举动掩饰恐惧" }, signal, true);
  const missing = await library.search(projectId, { query: "船长患有哪一种心脏病" }, signal, true);
  const unrelated = await library.search(projectId, { query: "神经网络如何分类图片" }, signal, true);
  console.info({ correct: unseen.hits[0]?.book.id === second.id && unseen.hits[0].paragraph === 3,
    relatedNoAnswer: missing.hits.length, unrelatedNoAnswer: unrelated.hits.length });
  expect(unseen.hits[0]).toMatchObject({ book: { id: second.id }, paragraph: 3 });
  expect([...missing.hits, ...unrelated.hits].every(h => h.match === "semantic")).toBe(true);
}, 90000);

it.skipIf(!process.env.HOBBES_LOCAL_FRENCH_SAMPLE)("checks preselected local long-form landmarks without exposing the text", async () => {
  const bytes = await readFile(process.env.HOBBES_LOCAL_FRENCH_SAMPLE!);
  const source = await prepareBook("local.txt", bytes, signal, () => {});
  const book = library.confirm(projectId, source, source.preview.fields);
  const query = async (text: string) => (await library.search(projectId, { query: text }, signal, false)).hits.map(h => h.paragraph);
  const lines = new TextDecoder().decode(bytes).split(/\r?\n/).filter(t => t.trim());
  const entrance = lines[5], visitor = lines[13];
  const index = source.paragraphs.findIndex(p => p.startsWith(visitor.slice(0, 50))) + 1;
  expect(index).toBeGreaterThan(0);
  expect(await query(entrance.slice(0, 60))).toContain(6);
  expect(await query("谁记下客人到达的时间")).toEqual([]);
  expect(await query("notait")).toContain(index);
  expect(library.read(projectId, { ...book, paragraph: index, length: 3 }).some(p => p.text.includes("cahier"))).toBe(true);
  expect(await query("satellite géostationnaire")).toEqual([]);
});
