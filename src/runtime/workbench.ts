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

export function parentLinks(folders: Iterable<{ id: string; children: string[] }>) {
  const links = new Map<string, string[]>();
  for (const folder of folders) for (const id of folder.children) links.set(id, [...(links.get(id) ?? []), folder.id]);
  return links;
}

export class Workbench {
  readonly entries = new Map<string, Entry>();
  readonly delivered = new Set<string>();
  readonly current = new Set<string>();
  readonly fresh = new Set<string>();
  constructor(
    public view: View,
    entries: Entry[],
    readonly check: (s: Source) => Check
  ) {
    for (const e of entries) this.entries.set(e.id, e);
  }
  folder(id: string) {
    return this.view.folders.find((f) => f.id === id);
  }
  paths(id: string) {
    const links = parentLinks(this.view.folders);
    const paths: string[][] = [];
    const visit = (key: string, path: string[]) => {
      if (paths.length >= 8) return;
      const parents = links.get(key);
      if (!parents) paths.push(path);
      else for (const p of parents) visit(p, [p, ...path]);
    };
    visit(id, []);
    return paths;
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
      for (const dep of e.depends) visit(dep);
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
          ? { summary: f.summary, note: f.note, basis: f.basis, quotes: f.quotes.map((q) => this.entries.get(q)?.text) }
          : {})
      };
    const e = this.entries.get(id);
    if (!e || blocked) return;
    const head = { id, role: e.role, at: e.at, tool: e.tool, status: marker || undefined };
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
    const ids = new Set<string>(recent);
    if (!compact) {
      const nested = parentLinks(this.view.folders);
      for (const f of this.view.folders) if (!nested.has(f.id) && this.view.levels[f.id] !== "archive") ids.add(f.id);
      for (const [id, level] of Object.entries(this.view.levels)) {
        if (level === "archive") continue;
        if (this.folder(id) && nested.has(id) && level !== "full") continue;
        if (!this.folder(id) && level !== "full") continue;
        ids.add(id);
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
            .quotes.filter((q) => !ids.has(q) && !omit.has(q))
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
            draft.entries.get(x)?.refs.some((s) => s.partial && s.kind !== "正文")
        )
      )
        throw Error("需附本次已读且有效的编号");
      if (op.op === "fold") {
        for (const ref of refs) if (v.levels[ref] === "full") delete v.levels[ref];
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
        f.title = op.title;
        continue;
      }
      const prior = draft.state(f.id);
      if (
        op.op === "summarize" &&
        prior.stale &&
        !prior.items.length &&
        !refs.some((id) => this.current.has(id) || (draft.folder(id) && this.delivered.has(id)))
      )
        throw Error("需重新核对下层依据");
      f.children = [...new Set([...f.children, ...refs])];
      if (op.op === "reference") continue;
      if (op.op === "note" && prior.stale) throw Error("先核对摘要");
      if (op.op === "summarize" && prior.stale) {
        const reads = refs.flatMap((r) => (this.current.has(r) ? (draft.entries.get(r)?.refs ?? []) : []));
        if (
          prior.items.length &&
          (!reads.length ||
            prior.items.some(
              ({ source: s, check: c }) =>
                c.status === "revoked" ||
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
    const depths = new Map<string, number>();
    function depth(id: string, path = new Set<string>()): number {
      if (path.has(id) || path.size > 24) throw Error("目录嵌套无效");
      if (depths.has(id)) return depths.get(id)!;
      const d = 1 + Math.max(0, ...(draft.folder(id)?.children ?? []).map((x) => depth(x, new Set([...path, id]))));
      if (d > 24) throw Error("目录过深");
      depths.set(id, d);
      return d;
    }
    v.folders.forEach((f) => depth(f.id));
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
