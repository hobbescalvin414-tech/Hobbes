import { afterEach, describe, expect, it, vi } from "vitest";
import { CharacterReports } from "../src/app/characterReports";
import { characterSnapshot, traceCharacter, verifyCharacterEvent, type CharacterEvent, type CharacterRequest, type LocatedEvent } from "../src/domain/characterReport";
import { AgentRuntime, FakeProvider, MemoryExecutionJournal, toolCallEvents as call } from "../src/runtime";
import { characterContext, collectCharacter, composeCharacter } from "../src/runtime/characterTasks";
import { SqliteStore } from "../src/storage/SqliteStore";
import type { DocumentContent } from "../src/domain/document";
import type { ProviderEvent } from "../src/runtime/types";

const stores: SqliteStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const letter = "璇把信放在桌上。";
const hidden = "她不知道，青桥已经拆了。";
const note = "阿宁读到青桥已经拆了。";
const told = "阿宁告诉璇，青桥已经拆了。";
const end = "越界内容";
const lines = [told, letter + hidden, note + end];
const prose = (...lines: string[]): DocumentContent => ({
  schemaVersion: 1,
  value: { type: "doc", content: lines.map(text => ({ type: "paragraph", content: [{ type: "text", text }] })) }
});
const events: CharacterEvent[] = [
  { piece: 1, quote: told, kind: "tell", actor: "阿宁", recipient: "璇", fact: 1, happened: 0, learned: 3 },
  { piece: 2, quote: letter, kind: "action", actor: "璇", recipient: "", fact: 2, happened: 1, learned: 1 },
  { piece: 2, quote: hidden, kind: "reader", actor: "旁白", recipient: "", fact: 1, happened: 0, learned: 1 },
  { piece: 3, quote: note, kind: "witness", actor: "阿宁", recipient: "", fact: 1, happened: 0, learned: 2 }
];
const extract = (asOf: number, entries = events) => call("trace", "submit_character_events", {
  events: entries, asOf, ambiguous: false, unknown: ["不可传给自述的未知项"]
});
const read = call("read", "read_character_text", { start: 1, count: 10 });
const submit = call("report", "present_character", { passages: [
  { text: "我把信搁下。", inference: false, evidence: [1] },
  { text: "我拆开了信。", inference: false, evidence: [1] },
  { text: "依据有误。", inference: true, evidence: [900] }
] });

function setup(responses: ProviderEvent[][]) {
  const store = new SqliteStore(":memory:");
  stores.push(store);
  const data = store.createProject({ template: "chapters", projectTitle: "绝密书名", documents: [
    { title: "绝密章名", content: prose(...lines) }, { title: "绝密后章", content: prose("不可读的后章") }
  ] });
  const provider = new FakeProvider(responses.flatMap(step=>step===submit ? [step,call("audit","check_passages",{supported:[true,false]})] : [step]));
  const service = new CharacterReports(store, () => new AgentRuntime({
    provider, contextMode: "folding", tools: [], contextContributors: [characterContext], executionJournal: new MemoryExecutionJournal()
  }));
  const from = 1 + lines[0].length + 2 + lines[1].length + 2;
  const request: CharacterRequest = {
    projectId: data.project.id, name: "璇", aliases: ["别称"], perspective: "self", moment: "当晚",
    until: { documentId: data.documents[0].id, from, to: from + note.length, quote: note }
  };
  return { store, service, data, provider, request };
}

describe("character reports", () => {
  it("re-reads once after missing evidence and corrects a reversed action before saving",async()=>{
    const {request,service,provider}=setup([read,extract(1,[]),read,extract(1),submit]);
    await service.start(request,new AbortController().signal);
    expect(new Set(provider.requests.map(r=>r.invocationId)).size).toBe(4);
    expect(JSON.stringify(provider.requests.at(-1))).not.toContain("青桥");
    const revealed = {...events[1],quote:"她没有拆"};
    const snapshot = new Map([[2,{piece:2,chapter:1,paragraph:1,offset:0,text:"她没有拆，拿茶杯把它压平。"}]]);
    const task = composeCharacter(request,{events:[revealed],asOf:1,unknown:[],ambiguous:false},snapshot).task;
    const answer = (text:string)=>task.primaryTerminal.input.safeParse({passages:[{text,evidence:[1],inference:false}]});
    expect(answer("我直接拆开了。").success).toBe(false);
    expect(answer("我没有拆。").success).toBe(true);
    const piece=snapshot.get(2)!;
    piece.text="璇没有拆信。";
    const compose=(quote:string)=>composeCharacter(request,{events:[{...revealed,quote}],asOf:1,unknown:[],ambiguous:false},snapshot);
    for (const quote of [piece.text,"拆信。"]) {
      expect(compose(quote).task.primaryTerminal.input.safeParse({passages:[{text:"我拆开了信。",evidence:[1],inference:false}]}).success).toBe(false);
    }
    piece.text="璇转身离开，背后的信封里其实藏着暗号。";
    expect(compose(piece.text).input.excerpts[0].quote).toBe("璇转身离开");
  });
  it("keeps a negated action without appending the narrator's hidden explanation", () => {
    const quote = "拿茶杯把它压平";
    const piece = { piece: 2, chapter: 1, paragraph: 1, offset: 0, text: letter + "她没有拆，" + quote + "。" + hidden };
    const verified = verifyCharacterEvent({ ...events[1], quote }, new Map([[2, piece]]));
    expect(verified?.quote).toBe("她没有拆，拿茶杯把它压平");
    expect(verified?.offset).toBe(letter.length);
  });
  it("sends only authorized text to extraction and only known excerpts to a fresh narrator, even with flashbacks", async () => {
    const { request, provider, service, store, data } = setup([read, extract(1), submit, read, extract(3), submit]);
    const first = await service.start(request, new AbortController().signal);
    const second = await service.start({ ...request, moment: "次日" }, new AbortController().signal);
    expect(first.report.passages.map(p => p.text)).toEqual(["我把信搁下。"]);
    expect(second.report.evidence.at(-1)?.path).toEqual([3, 0]);
    const [scope, source, voice, audit, , , later] = provider.requests;
    expect(audit.tools).toEqual([]);
    expect(JSON.stringify(audit)).not.toContain("青桥");
    expect(JSON.stringify(scope)).not.toContain(letter);
    expect(JSON.stringify(source)).toContain(hidden);
    expect(JSON.stringify(provider.requests)).not.toMatch(/越界内容|绝密|不可读的后章/);
    expect(voice.invocationId).not.toEqual(scope.invocationId);
    expect(voice.tools).toEqual([]);
    expect(JSON.stringify(voice)).not.toMatch(/青桥|未知项|别称|read_character_text|USER.md/);
    expect(JSON.stringify(voice)).toContain(letter);
    expect(JSON.stringify(later)).toContain(told);
    expect(JSON.stringify(later)).not.toContain(note);
    expect(store.getProject(request.projectId)).toEqual(data);
    expect(service.list(request.projectId)).toHaveLength(2);
    store.saveDocument(data.documents[0].id, prose("新稿", letter, letter), 1);
    expect(service.list(request.projectId).find(r => r.report.id === first.report.id)).toEqual(first);
    await expect(service.start(request, new AbortController().signal)).rejects.toThrow("选段已变化");
  });

  it("tracks independent witnesses, missing links, same-time transfers and belief separately", () => {
    const located: LocatedEvent[] = events.map(e => ({ ...e, chapter: 1, paragraph: e.piece, offset: 0 }));
    const [tell, , , witness] = located;
    expect(traceCharacter([tell], "璇", 3).size).toBe(0);
    expect(traceCharacter([tell, { ...witness, learned: 3 }], "璇", 3).size).toBe(0);
    expect(traceCharacter([tell, { ...witness, kind: "belief" }], "璇", 3).size).toBe(0);
    expect(traceCharacter([{ ...witness, actor: "璇" }], "璇", 3).size).toBe(1);
    expect(traceCharacter([tell, witness], "璇", 3).get(tell)).toEqual([1, 0]);
  });

  it("does not grant evidence on search, undelivered reads, ambiguous names or mismatched text", async () => {
    const { data, request, provider, service } = setup([call("find", "find_character_text", { query: "璇", start: 1 }), extract(1)]);
    await expect(service.start(request, new AbortController().signal)).rejects.toThrow("可靠原句");
    expect(provider.requests).toHaveLength(2);
    const snapshot = characterSnapshot(data);
    const { delivered } = collectCharacter(request, snapshot);
    const value = { events, asOf: 1, ambiguous: false, unknown: [] };
    expect(() => composeCharacter(request, value, delivered)).toThrow("可靠原句");
    delivered.set(2, snapshot.pieces[1]);
    expect(() => composeCharacter(request, { ...value, ambiguous: true }, delivered)).toThrow("别名");
    expect(() => composeCharacter(request, { ...value, events: [{ ...events[1], quote: "捏造" }] }, delivered)).toThrow("可靠原句");
    const mixed = { ...events[1], quote: lines[1] };
    expect(() => composeCharacter(request, { ...value, events: [mixed, events[2]] }, delivered)).toThrow("可靠原句");
    const aside = { ...events[1], quote: "璇把信放在桌上，却不知道青桥已经拆了。" };
    delivered.set(2, { ...snapshot.pieces[1], text: aside.quote });
    expect(() => composeCharacter(request, { ...value, events: [aside] }, delivered)).toThrow("可靠原句");
  });

  it("preserves reader-only context for author reading and retries failed saves without regenerating", async () => {
    const { store, service, provider, request } = setup([read, extract(1), submit]);
    store.db.exec("CREATE TRIGGER fail_report BEFORE INSERT ON character_reports BEGIN SELECT RAISE(ABORT, 'test'); END;");
    const result = await service.start({ ...request, perspective: "reading" }, new AbortController().signal);
    expect(result.saved).toBe(false);
    expect(JSON.stringify(provider.requests[2])).toContain(hidden);
    expect(result.report.evidence.at(-1)?.readerOnly).toBe(true);
    const other = store.createProject({ template: "single", projectTitle: "另一本书" });
    expect(() => service.save(other.project.id, result.report.id)).toThrow();
    expect(service.list(other.project.id)).toEqual([]);
    store.db.exec("DROP TRIGGER fail_report");
    expect(service.save(request.projectId, result.report.id).saved).toBe(true);
    expect(provider.requests).toHaveLength(4);
    store.trashProject(request.projectId);
    expect(() => service.list(request.projectId)).toThrow();
    store.restoreProject(request.projectId);
    expect(service.list(request.projectId)).toHaveLength(1);
    store.trashProject(request.projectId);
    store.deleteProject(request.projectId);
    expect(store.db.prepare("SELECT * FROM character_reports").all()).toHaveLength(0);
  });

  it("rejects cancellation during generation and preserves the previous report", async () => {
    const { service, provider, request } = setup([read, extract(1), submit, read, extract(1), submit]);
    const old = await service.start(request, new AbortController().signal);
    const controller = new AbortController();
    const stream = provider.stream.bind(provider);
    vi.spyOn(provider, "stream").mockImplementation(async function* (r, c) {
      if (r.primaryTerminal.name === "present_character") controller.abort();
      yield* stream(r, c);
    });
    await expect(service.start(request, controller.signal)).rejects.toThrow();
    expect(service.list(request.projectId)).toEqual([old]);
  });
});
