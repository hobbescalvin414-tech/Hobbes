import { z } from "zod";

export type Source = {
  kind: "正文" | "资料" | "记忆" | "画像" | "故事" | "批注" | "创作记录";
  key: string;
  version: string;
  start?: number;
  end?: number;
  hash?: string;
  at?: string;
  partial?: boolean;
};
export type Check = {
  status: "current" | "changed" | "unknown" | "revoked";
  at?: string;
  start?: number;
  end?: number;
  now?: string;
};
export type Entry = {
  id: string;
  turn: string;
  role: "user" | "assistant" | "tool";
  at: string;
  text: string;
  refs: Source[];
  depends: string[];
  tool?: string;
  stub?: boolean;
  versions?: Record<string, number>;
};
type Level = "full" | "summary" | "title" | "archive";
type Folder = {
  id: string;
  title: string;
  summary: string;
  note?: string;
  children: string[];
  basis: string[];
  quotes: string[];
  revision: number;
  versions: Record<string, number>;
  dirty?: boolean;
  at: string;
};
export type View = {
  folders: Folder[];
  levels: Record<string, Level>;
  access: Record<string, string>;
  serial: number;
  maintenance?: { through: number; before: number; after: number; deep: boolean };
};
export const emptyView = (): View => ({ folders: [], levels: {}, access: {}, serial: 0 });
const id = z.string().min(1).max(100);
const ids = z.array(id).min(1).max(200);
const brief = z.string().trim().min(1).max(4000);
const fields = { summary: brief, note: brief.optional(), quotes: z.array(id).max(8).optional() };
export const durableOperations = z.strictObject({
  operations: z
    .array(
      z.discriminatedUnion("op", [
        z.strictObject({ op: z.literal("fold"), ids, title: id, ...fields }),
        z.strictObject({ op: z.literal("summarize"), id, ids, ...fields }),
        z.strictObject({ op: z.literal("rename"), id, title: id }),
        z.strictObject({ op: z.literal("reference"), id, ids }),
        z.strictObject({ op: z.literal("note"), id, ids, note: brief }),
        z.strictObject({ op: z.literal("visibility"), id, level: z.enum(["full", "summary", "title", "archive"]) }),
        z.strictObject({
          op: z.literal("expand"),
          id,
          neighbors: z.int().min(0).max(3).optional(),
          offset: z.int().nonnegative().optional()
        }),
        z.strictObject({ op: z.literal("evict"), id })
      ])
    )
    .min(1)
    .max(80)
});
export type Operations = z.infer<typeof durableOperations>["operations"];

// Both invocation-local tools and durable conversations use the same directory graph.
// The task profile chooses whether an original may be discarded and which bodies are visible.
export class Directory<F extends { id: string; children: string[] }> {
  readonly folders = new Map<string, F>();
  readonly parents = new Map<string, string[]>();
  constructor(folders: Iterable<F>) {
    for (const folder of folders) {
      this.folders.set(folder.id, folder);
      for (const id of folder.children) {
        const links = this.parents.get(id) ?? [];
        links.push(folder.id);
        this.parents.set(id, links);
      }
    }
  }
  paths(id: string, limit = Infinity) {
    const result: string[][] = [];
    const visit = (key: string, path: string[]) => {
      if (result.length >= limit) return;
      const parents = this.parents.get(key);
      if (!parents) result.push(path);
      else for (const p of parents) visit(p, [p, ...path]);
    };
    visit(id, []);
    return result;
  }
  members(root: string) {
    const members = new Set<string>();
    const visit = (id: string) => {
      if (members.has(id)) return;
      members.add(id);
      this.folders.get(id)?.children.forEach(visit);
    };
    visit(root);
    return members;
  }
  validate() {
    const depths = new Map<string, number>();
    const depth = (id: string, path = new Set<string>()): number => {
      if (path.has(id) || path.size > 24) throw Error("目录嵌套无效");
      if (depths.has(id)) return depths.get(id)!;
      let max = 0;
      for (const child of this.folders.get(id)?.children ?? [])
        max = Math.max(max, depth(child, new Set([...path, id])));
      if (max >= 24) throw Error("目录过深");
      depths.set(id, max + 1);
      return max + 1;
    };
    this.folders.forEach((f) => depth(f.id));
  }
}

export class Workbench {
  readonly entries = new Map<string, Entry>();
  readonly delivered = new Set<string>();
  readonly current = new Set<string>();
  readonly seenVersions = new Map<string, number>();
  deliver(id: string) {
    if (this.entries.get(id)?.stub) return;
    this.delivered.add(id);
    const f = this.folder(id);
    if (f) this.seenVersions.set(id, f.revision);
  }
  archived(id: string) {
    if (this.view.levels[id] === "archive") return true;
    return this.paths(id).every((path) => path.some((p) => this.view.levels[p] === "archive"));
  }
  readonly fresh = new Set<string>();
  constructor(
    public view: View,
    entries: Entry[],
    readonly check: (s: Source) => Check
  ) {
    for (const e of entries) this.entries.set(e.id, e);
  }
  // Only generated content inherits verbatim reuse. A later author message stays independent.
  repeated(text: string) {
    const matches: string[] = [];
    const grams = new Set<string>();
    for (let i = 0; i <= text.length - 6; i++) grams.add(text.slice(i, i + 6));
    for (const id of this.delivered) {
      const e = this.entries.get(id);
      const f = this.folder(id);
      const body = e?.text ?? f?.summary;
      if (!body || body.length < 4) continue;
      if (body.length < 6) {
        if (text.includes(body)) matches.push(id);
        continue;
      }
      for (let i = 0; i <= body.length - 6; i++)
        if (grams.has(body.slice(i, i + 6))) {
          matches.push(id);
          break;
        }
    }
    return matches;
  }
  private graph?: Directory<Folder>;
  private graphState?: View;
  private directory() {
    if (!this.graph || this.graphState !== this.view || this.graph.folders.size !== this.view.folders.length) {
      this.graphState = this.view;
      this.graph = new Directory(this.view.folders);
    }
    return this.graph;
  }
  folder(id: string) {
    return this.directory().folders.get(id);
  }
  paths(id: string) {
    return this.directory().paths(id, 8);
  }
  state(id: string) {
    const changes = new Map<string, { source: Source; check: Check }>();
    const seen = new Set<string>();
    let dirty = false,
      blocked = false;
    const visit = (key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      const f = this.folder(key);
      if (f) {
        if (f.dirty) dirty = true;
        for (const child of f.basis) {
          if ((this.folder(child)?.revision ?? 0) !== f.versions[child]) dirty = true;
          visit(child);
        }
        return;
      }
      const e = this.entries.get(key);
      if (!e) {
        blocked = true;
        return;
      }
      for (const ref of e.refs) {
        const check = this.check(ref);
        if (check.status === "revoked") blocked = true;
        if (check.status !== "current") changes.set(JSON.stringify(ref), { source: ref, check });
      }
      for (const dep of e.depends) {
        if (e.versions?.[dep] !== undefined && e.versions[dep] !== this.folder(dep)?.revision) dirty = true;
        visit(dep);
      }
    };
    visit(id);
    const items = [...changes.values()];
    const stale = dirty || blocked || !!items.length;
    const labels = new Set(
      items.map(({ source, check }) =>
        check.status === "unknown" ? "待核对" : (source.kind === "正文" ? "原文" : source.kind) + "已改"
      )
    );
    const dates = items.map((x) => x.check.at);
    const latest =
      dates.length && dates.every(Boolean) ? dates.sort((a, b) => Date.parse(a!) - Date.parse(b!)).at(-1) : undefined;
    const marker = stale
      ? "[" + ([...labels].join("、") || "待核对") + (latest ? " lastModified=" + latest : "") + "]"
      : "";
    return { stale, blocked, marker, items };
  }
  describe(id: string, level: Level = "full", historical = false) {
    const { stale, blocked, marker, items } = this.state(id);
    const f = this.folder(id);
    if (f)
      return {
        id,
        title: stale ? "待复核主题" : f.title,
        status: marker || undefined,
        ...(!stale && level !== "title"
          ? {
              summary: f.summary,
              note: f.note,
              basis: f.basis,
              quotes: f.quotes.filter((q) => !this.archived(q)).map((q) => this.entries.get(q)?.text)
            }
          : {})
      };
    const e = this.entries.get(id);
    if (!e || blocked) return;
    const head = { id, role: e.role, at: e.at, tool: e.tool, status: marker || undefined };
    if (e.stub) return { ...head, sources: e.refs, instruction: "按来源回读" };
    if (level !== "full") return head;
    if (stale && !historical) {
      if (e.role === "assistant") return { ...head, text: "当时版本，按编号回读" };
      if (e.role === "tool")
        return {
          ...head,
          changes: items.slice(0, 5).map(({ source, check }) => ({ source, ...check })),
          old: e.text.length <= 500 && items.every((x) => x.source.kind === "正文" && x.check.now) ? e.text : undefined
        };
    }
    return { ...head, text: e.text, sources: e.refs.map((s) => ({ ...s, currentStart: this.check(s).start })) };
  }
  visible(recent: string[], omit = new Set<string>(), compact = false) {
    const ids = new Set<string>(recent.filter((id) => !this.archived(id)));
    if (!compact) {
      const nested = this.directory().parents;
      for (const f of this.view.folders) if (!nested.has(f.id) && this.view.levels[f.id] !== "archive") ids.add(f.id);
      for (const [id, level] of Object.entries(this.view.levels)) {
        if (level === "archive") continue;
        if (this.folder(id) && nested.has(id) && level !== "full") continue;
        if (!this.folder(id) && level !== "full") continue;
        if (!this.archived(id)) ids.add(id);
      }
    }
    const out: unknown[] = [];
    const versions = new Set<string>();
    const shown = new Set<string>();
    const add = (id: string, level: Level) => {
      if (shown.has(id) || omit.has(id) || level === "archive") return;
      const item = this.describe(id, level);
      if (!item) return;
      const entry = this.entries.get(id);
      if (entry?.role === "tool" && entry.refs.length) {
        const key = JSON.stringify(entry.refs);
        if (versions.has(key)) return;
        versions.add(key);
      }
      shown.add(id);
      if (entry || !this.folder(id)?.quotes.length || !("quotes" in item)) out.push(item);
      else
        out.push({
          ...item,
          quotes: this.folder(id)!
            .quotes.filter((q) => !ids.has(q) && !omit.has(q) && !this.archived(q))
            .map((q) => ({ id: q, text: this.entries.get(q)?.text }))
        });
      const f = this.folder(id);
      if (f && level === "full")
        for (const child of f.children) {
          if (this.view.levels[child] === "archive") continue;
          if (this.folder(child)) add(child, "full");
          else ids.add(child);
        }
    };
    for (const f of this.view.folders) if (ids.has(f.id)) add(f.id, this.view.levels[f.id] ?? "summary");
    for (const e of this.entries.values()) if (ids.has(e.id)) add(e.id, "full");
    return { out, shown };
  }
  // Apply to a disposable copy, including nested dependency revisions.
  apply(operations: Operations, organizing: boolean) {
    const draft = new Workbench(structuredClone(this.view), [...this.entries.values()], this.check);
    const v = draft.view,
      created: string[] = [];
    if (!organizing && operations.length > 8) throw Error("日常只做局部调整");
    for (const op of operations) {
      if (op.op === "expand") continue;
      const refs = "ids" in op ? [...new Set(op.ids)] : [];
      const key = op.op === "fold" ? "F" + ++v.serial : op.id;
      if (
        refs.some(
          (x) =>
            (!this.delivered.has(x) && !created.includes(x)) ||
            draft.state(x).stale ||
            draft.entries.get(x)?.stub ||
            draft.entries.get(x)?.refs.some((s) => s.partial) ||
            (draft.folder(x) && !created.includes(x) && this.seenVersions.get(x) !== draft.folder(x)?.revision)
        )
      )
        throw Error("需附本次已读且有效的编号");
      if (op.op === "fold") {
        for (const ref of refs)
          for (const member of new Directory(v.folders).members(ref))
            if (v.levels[member] === "full") delete v.levels[member];
        v.folders.push({
          id: key,
          title: op.title,
          summary: op.summary,
          children: refs,
          basis: refs,
          revision: 0,
          versions: {},
          quotes: [],
          at: new Date().toISOString()
        });
        created.push(key);
      }
      const f = draft.folder(key);
      if (!f && !draft.entries.has(key)) throw Error("编号无效");
      if (op.op === "visibility" || op.op === "evict") {
        const level = op.op === "evict" ? "title" : op.level;
        if (organizing && level === "full") throw Error("整理不能预展开原文");
        v.levels[key] = level;
        continue;
      }
      if (!f) throw Error("需要目录编号");
      if (op.op === "rename") {
        if (
          draft.state(key).stale ||
          (!created.includes(key) &&
            this.seenVersions.get(key) !== f.revision &&
            !f.basis.every((r) => this.delivered.has(r)))
        )
          throw Error("先核对目录依据");
        f.title = op.title;
        f.revision++;
        continue;
      }
      const prior = draft.state(f.id);
      if (
        op.op === "summarize" &&
        prior.stale &&
        f.basis.some(
          (id) =>
            draft.folder(id)?.revision !== undefined &&
            f.versions[id] !== draft.folder(id)?.revision &&
            (!refs.includes(id) || this.seenVersions.get(id) !== draft.folder(id)?.revision)
        )
      )
        throw Error("需重新核对下层依据");
      f.children = [...new Set([...f.children, ...refs])];
      if (op.op === "reference") continue;
      if (op.op === "note" && prior.stale) throw Error("先核对摘要");
      if (op.op === "summarize" && f.basis.some((id) => !refs.includes(id))) f.title = "已更新主题";
      if (op.op === "summarize" && prior.stale) {
        const reads = refs.flatMap((r) => (this.current.has(r) ? (draft.entries.get(r)?.refs ?? []) : []));
        if (
          prior.items.length &&
          (!reads.length ||
            prior.items.some(
              ({ source: s, check: c }) =>
                c.status === "revoked" ||
                c.status === "unknown" ||
                !reads.some(
                  (r) =>
                    !r.partial &&
                    r.kind === s.kind &&
                    r.key === s.key &&
                    (!s.start ||
                      (!!r.start && r.start <= (c.start ?? s.start) && (r.end ?? 0) >= (c.end ?? s.end ?? s.start)))
                )
            ))
        )
          throw Error("请回读全部变化位置，再附新依据");
        f.title = "已复核主题";
      }
      f.revision++;
      f.dirty = false;
      f.basis = op.op === "note" ? [...new Set([...f.basis, ...refs])] : refs;
      f.versions = Object.fromEntries(f.basis.map((r) => [r, draft.folder(r)?.revision ?? 0]));
      if (op.op !== "note") {
        f.summary = op.summary;
        f.quotes = op.quotes ?? [];
        if (f.quotes.some((q) => !refs.includes(q) || draft.entries.get(q)?.role !== "user"))
          throw Error("引用需附作者原话编号");
        v.levels[key] = "summary";
      }
      f.note = op.note;
    }
    new Directory(v.folders).validate();
    this.view = v;
    return created;
  }
  remove(ids: Set<string>) {
    let again = true;
    while (again) {
      again = false;
      for (const f of this.view.folders) {
        if (ids.has(f.id)) continue;
        f.children = f.children.filter((id) => !ids.has(id));
        if (f.basis.some((id) => ids.has(id))) {
          ids.add(f.id);
          again = true;
        }
      }
    }
    this.view.folders = this.view.folders.filter((f) => !ids.has(f.id));
    for (const id of ids) {
      delete this.view.levels[id];
      delete this.view.access[id];
    }
  }
}
