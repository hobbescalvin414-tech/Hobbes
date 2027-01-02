import { randomUUID } from "node:crypto";
import { characterSnapshot, type CharacterReport, type CharacterRequest, type CharacterResult } from "../domain/characterReport";
import { auditCharacter, collectCharacter, composeCharacter } from "../runtime/characterTasks";
import type { RuntimeHandle } from "../runtime/types";
import type { AgentRuntime } from "../runtime/runtime";
import type { SqliteStore } from "../storage/SqliteStore";

async function finish<T>(handle: RuntimeHandle<T>, signal: AbortSignal) {
  const cancel = () => handle.cancel("人物报告已取消。");
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    const result = await handle.result;
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export class CharacterReports {
  private readonly pending = new Map<string, CharacterReport>();

  constructor(private readonly store: Pick<SqliteStore, "getProject" | "db" | "recoveryDocumentIds">,
    private readonly capture: () => Pick<AgentRuntime, "start">) {}

  async start(request: CharacterRequest, signal: AbortSignal): Promise<CharacterResult> {
    signal.throwIfAborted();
    const { projectId, name, aliases, moment, perspective, until } = request;
    if (this.store.recoveryDocumentIds(projectId).length) throw new Error("请先处理正文恢复。");
    const snapshot = characterSnapshot(this.store.getProject(projectId), until);
    const { documents, capturedAt, structureRevision } = snapshot;
    const project = { projectId, structureRevision, currentDocumentId: documents[0].id, currentDocumentRevision: documents[0].revision };
    const runtime = this.capture();
    const extract = async (repair:boolean)=>{
      signal.throwIfAborted();
      const extraction = collectCharacter(request,snapshot,repair);
      const result = await finish(runtime.start(extraction.task,extraction.input,project),signal);
      return {result,delivered:extraction.delivered};
    };
    let first = await extract(false);
    let writing;
    try {
      writing = composeCharacter(request, first.result.value, first.delivered);
    } catch (error) {
      if (!first.delivered.size || first.result.value.ambiguous) throw error;
      first = await extract(true);
      writing = composeCharacter(request,first.result.value,first.delivered);
    }
    signal.throwIfAborted();
    const second = await finish(runtime.start(writing.task, writing.input, project), signal);
    const { events, evidence, asOf } = writing;
    // Check one sentence at a time so an unsupported interpretation cannot
    // erase a supported action in the same paragraph.
    const draft = second.value.passages.filter(p => p.evidence.every(id => evidence[id - 1]))
      .flatMap((p,paragraph)=>(p.text.match(/[^。！？!?\n]+[。！？!?]*[”’」』]*/gu) ?? [])
        .filter(s=>s.trim()).map(text=>({...p,text,paragraph})));
    if (!draft.length) throw new Error("报告中的判断缺少有效原句，请重新生成。");
    signal.throwIfAborted();
    const audit = await finish(runtime.start(auditCharacter(writing.input,draft,perspective==="self"),null,project),signal);
    const paragraphs = new Map<number,CharacterReport["passages"][number]>();
    draft.forEach(({paragraph,...sentence},i)=>{
      if (!audit.value.supported[i]) return;
      const previous = paragraphs.get(paragraph);
      if (previous) previous.text+=sentence.text;
      else paragraphs.set(paragraph,sentence);
    });
    const passages = [...paragraphs.values()];
    if (!passages.length) throw new Error("报告中的判断缺少有效原句，请重新生成。");
    signal.throwIfAborted();
    this.requireActive(projectId);
    const report: CharacterReport = {
      id: randomUUID(), projectId, createdAt: new Date().toISOString(),
      request: { projectId, name, aliases, moment, perspective, limited: !!until },
      source: { documents, capturedAt, structureRevision },
      asOf, events, evidence, passages,
      provenance: {
        extraction: first.result.diagnostics.invocationId, writing: second.diagnostics.invocationId, audit:audit.diagnostics.invocationId,
        provider: second.diagnostics.provider, model: second.diagnostics.model
      }
    };
    this.pending.set(report.id, report);
    try {
      return this.save(projectId, report.id);
    } catch {
      return { report, saved: false };
    }
  }

  list(projectId: string): CharacterResult[] {
    this.requireActive(projectId);
    const rows = this.store.db.prepare("SELECT report_json FROM character_reports WHERE project_id = ? ORDER BY created_at DESC").all(projectId);
    return [
      ...[...this.pending.values()].filter(report => report.projectId === projectId).reverse().map(report => ({ report, saved: false })),
      ...rows.map(row => ({ report: JSON.parse(String(row.report_json)) as CharacterReport, saved: true }))
    ];
  }

  save(projectId: string, id: string): CharacterResult {
    this.requireActive(projectId);
    const report = this.pending.get(id);
    if (!report || report.projectId !== projectId) throw new Error("找不到待保存的人物报告。");
    this.store.db.prepare("INSERT INTO character_reports(id, project_id, created_at, report_json) VALUES (?, ?, ?, ?)")
      .run(id, projectId, report.createdAt, JSON.stringify(report));
    this.pending.delete(id);
    return { report, saved: true };
  }

  flush() {
    for (const report of this.pending.values()) this.save(report.projectId, report.id);
  }

  private requireActive(projectId: string) {
    if (!this.store.db.prepare("SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL").get(projectId)) {
      throw new Error("作品已不可用。");
    }
  }
}
