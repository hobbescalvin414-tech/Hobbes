import { deflateSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import type { Baseline, ChatSources } from "../app/chatSources";
import type { AuthorProfiles } from "../app/authorProfiles";
import { emptyView, Workbench, type Entry, type View } from "../runtime/workbench";
import type { PublicTurn } from "../shared/chat";
import type { SqliteStore } from "./SqliteStore";
import { TagService } from "../app/tagService";

export type Effect = {
  kind: "正文事实" | "作者设想" | "讨论假设" | "画像候选";
  text: string;
  sources: string[];
  path?: string;
  revision?: number;
};
export type Turn = PublicTurn & {
  completed?: number;
  base: Baseline;
  entries: Entry[];
  effects: Effect[];
  calls: { attempt: number; id: string; name: string; input: unknown; result: unknown }[];
};
export const messageId = (role: "user" | "assistant", turn: string) => (role === "user" ? "U" : "A") + turn;
export function transaction<T>(store: SqliteStore, work: () => T) {
  store.db.exec("SAVEPOINT chat_write");
  try {
    const result = work();
    store.db.exec("RELEASE chat_write");
    return result;
  } catch (error) {
    store.db.exec("ROLLBACK TO chat_write; RELEASE chat_write");
    throw error;
  }
}
// Encode adjacent Unicode code points as single FTS terms, including CJK and punctuation.
export function pairs(value: string) {
  const chars = [...value.toLowerCase()];
  const terms = new Set<string>();
  for (let i = 1; i < chars.length; i++)
    terms.add(chars[i - 1].codePointAt(0)!.toString(36) + "z" + chars[i].codePointAt(0)!.toString(36));
  return [...terms];
}
function turnState(t: Turn) {
  return JSON.stringify({
    ...t,
    calls: [],
    entries: t.status === "done" ? t.entries.map((e) => (e.role === "tool" ? { ...e, text: "" } : e)) : t.entries
  });
}
export class ChatStore {
  constructor(
    readonly store: SqliteStore,
    readonly profiles: AuthorProfiles
  ) {
    store.db.exec(
      `UPDATE chat_turns SET state=json_set(state,'$.status','interrupted') WHERE json_extract(state,'$.status')='pending'`
    );
  }
  turns(project: string): Turn[] {
    return this.store.db
      .prepare("SELECT state FROM chat_turns WHERE project_id=? ORDER BY seq")
      .all(project)
      .map((r) => {
        const t: Turn = JSON.parse(String(r.state));
        if (t.status === "done")
          for (const e of t.entries)
            if (e.role === "tool") {
              let cached: string | undefined;
              Object.defineProperty(e, "text", {
                enumerable: false,
                get: () =>
                  (cached ??= String(
                    this.store.db.prepare("SELECT body FROM chat_index WHERE turn_id=? AND id=?").get(t.id, e.id)
                      ?.body ?? "按来源回读"
                  ))
              });
            }
        return t;
      });
  }
  view(project: string): { version: number; state: View } {
    const row = this.store.db.prepare("SELECT version,state FROM chat_views WHERE project_id=?").get(project);
    return row
      ? { version: Number(row.version), state: JSON.parse(String(row.state)) }
      : { version: 0, state: emptyView() };
  }
  commit(project: string, version: number, state: View) {
    const result = this.store.db
      .prepare(
        `INSERT INTO chat_views(project_id,version,state)
      SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM projects WHERE id=? AND deleted_at IS NULL)
      ON CONFLICT(project_id) DO UPDATE SET version=excluded.version,state=excluded.state WHERE chat_views.version=?`
      )
      .run(project, version + 1, JSON.stringify(state), project, version);
    if (!result.changes) throw Error("工作台已变化");
  }
  start(project: string, t: Turn, source: ChatSources) {
    transaction(this.store, () => {
      source.save();
      if (t.attempt === 1)
        this.store.db
          .prepare("INSERT INTO chat_turns(project_id,id,state) VALUES (?,?,?)")
          .run(project, t.id, turnState(t));
      else this.update(project, t);
    });
  }
  update(project: string, t: Turn) {
    const call = t.calls.at(-1);
    if (call)
      this.store.db
        .prepare("INSERT OR IGNORE INTO chat_traces VALUES (?,?,?,?)")
        .run(t.id, call.attempt, call.id, deflateSync(JSON.stringify(call)));
    if (
      !this.store.db
        .prepare("UPDATE chat_turns SET state=? WHERE project_id=? AND id=?")
        .run(turnState(t), project, t.id).changes
    )
      throw Error("该轮已删除");
  }
  complete(project: string, t: Turn, version: number, bench: Workbench) {
    transaction(this.store, () => {
      for (const e of t.entries)
        if (e.role !== "tool" && !bench.view.levels[e.id] && !bench.view.folders.some((f) => f.children.includes(e.id)))
          bench.view.levels[e.id] = "full";
      t.completed = version + 1;
      this.commit(project, version, bench.view);
      for (const entry of t.entries) {
        const row = this.store.db
          .prepare("INSERT INTO chat_index(turn_id,id,role,body) VALUES (?,?,?,?)")
          .run(t.id, entry.id, entry.role, entry.text);
        this.store.db
          .prepare("INSERT INTO chat_terms(rowid,pairs) VALUES (?,?)")
          .run(row.lastInsertRowid, pairs(entry.text).join(" "));
      }
      for (const effect of t.effects) {
        if (effect.sources.some((id) => bench.state(id).stale)) continue;
        if (effect.kind === "画像候选") {
          this.profiles.candidate(project, t.id, effect.text, effect.sources);
          continue;
        }
        const dir = this.store.getMemoryDirectory(project);
        const path = "chat-" + randomUUID() + ".md";
        const index = dir.files.find((f) => f.path === "MEMORY.md")!;
        const content = "# " + effect.kind + "\n\n" + effect.text;
        try {
          const result = this.store.commitMemoryChanges({
            projectId: project,
            mode: "interactive",
            invocationId: t.id,
            expectedGeneration: dir.generation,
            changes: [
              { operation: "create", path, content },
              {
                operation: "update",
                path: index.path,
                expectedRevision: index.revision,
                content: index.content + "\n- [" + effect.kind + "](" + path + ")"
              }
            ]
          });
          if (result.status === "committed") {
            effect.path = path;
            effect.revision = 1;
            t.base.memory[path] = 1;
            t.base.memory[index.path] = index.revision + 1;
          }
        } catch {
          /* A full Memory must not lose the reply. */
        }
      }
      this.update(project, t);
    });
  }
  decide(project: string, id: string, adopt: boolean) {
    return transaction(this.store, () => {
      const t = this.turns(project).find((x) => x.status === "done" && x.cards.some((c) => c.id === id));
      const card = t?.cards.find((c) => c.id === id);
      if (!card || !t || card.ignored || card.accepted) return;
      if (!adopt) {
        card.ignored = true;
        this.update(project, t);
        return;
      }
      const { documentId, revision, from, to, quote } = card.anchor;
      const d = this.store.getDocument(documentId);
      if (d?.projectId !== project || d.revision !== revision) throw Error("选段已改，请重新核对。");
      const tag = new TagService(this.store).add({ documentId, text: card.text, selection: { from, to, quote } });
      card.accepted = tag.id;
      this.update(project, t);
      return tag;
    });
  }
  revoke(project: string, source: ChatSources) {
    const entries = this.turns(project).flatMap((t) => t.entries);
    const blocked = entries
      .filter((e) => e.refs.some((ref) => source.check(ref).status === "revoked"))
      .map((e) => e.id);
    if (blocked.length) this.remove(project, undefined, blocked);
  }
  remove(project: string, id?: string, blocked?: string[]) {
    transaction(this.store, () => {
      const turns = this.turns(project),
        { state, version } = this.view(project);
      const erased = new Set(
        blocked ?? turns.filter((t) => !id || t.id === id).flatMap((t) => t.entries.map((e) => e.id))
      );
      const bench = new Workbench(
        state,
        turns.flatMap((t) => t.entries),
        () => ({ status: "current" })
      );
      const db = this.store.db;
      const removedPaths = new Set<string>();
      let count = -1;
      while (count !== erased.size) {
        count = erased.size;
        bench.remove(erased);
        for (const t of turns) {
          for (const effect of t.effects)
            if (((!id && !blocked) || t.id === id || effect.sources.some((x) => erased.has(x))) && effect.path)
              removedPaths.add(effect.path);
          for (const e of t.entries)
            if (
              e.depends.some((x) => erased.has(x)) ||
              e.refs.some((s) => s.kind === "记忆" && removedPaths.has(s.key))
            )
              erased.add(e.id);
        }
      }
      const files = this.store.getMemoryDirectory(project);
      for (const t of turns) {
        for (const e of t.effects) {
          if (!e.path || !removedPaths.has(e.path)) continue;
          const current = files.files.find((f) => f.path === e.path);
          if (current && current.revision === e.revision) {
            const dir = this.store.getMemoryDirectory(project),
              index = dir.files.find((f) => f.path === "MEMORY.md")!;
            const result = this.store.commitMemoryChanges({
              projectId: project,
              mode: "interactive",
              expectedGeneration: dir.generation,
              changes: [
                { operation: "delete", path: e.path, expectedRevision: current.revision },
                {
                  operation: "update",
                  path: index.path,
                  expectedRevision: index.revision,
                  content: index.content.replace("\n- [" + e.kind + "](" + e.path + ")", "")
                }
              ]
            });
            if (result.status !== "committed") throw Error("记忆已变化");
          }
        }
        if ((!id && !blocked) || t.id === id) {
          db.prepare("DELETE FROM chat_turns WHERE project_id=? AND id=?").run(project, t.id);
          continue;
        }
        if (t.reference && erased.has(t.reference)) delete t.reference;
        t.entries = t.entries.filter((e) => !erased.has(e.id));
        t.effects = t.effects.filter((e) => !e.sources.some((s) => erased.has(s)));
        if (erased.has(messageId("assistant", t.id))) {
          t.cards = t.cards.filter((c) => c.accepted);
          t.citations = [];
        }
        this.update(project, t);
      }
      for (const key of erased)
        db.prepare(
          "DELETE FROM chat_index WHERE id=? AND turn_id IN (SELECT id FROM chat_turns WHERE project_id=?)"
        ).run(key, project);
      this.profiles.withdrawChat(project, erased, blocked ? "revoked" : id);
      this.commit(project, version, id || blocked ? bench.view : emptyView());
      db.prepare(
        `DELETE FROM chat_documents WHERE project_id=? AND NOT EXISTS(
        SELECT 1 FROM chat_turns t,json_each(t.state,'$.base.docs') d WHERE t.project_id=chat_documents.project_id
        AND json_extract(d.value,'$.id')=document_id AND json_extract(d.value,'$.revision')=revision)`
      ).run(project);
      if (!id && !blocked)
        db.prepare("DELETE FROM chat_edits WHERE document_id IN (SELECT id FROM documents WHERE project_id=?)").run(
          project
        );
    });
  }
}
