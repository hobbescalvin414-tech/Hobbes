import { diffArrays, diffChars } from "diff";
import { deflateSync, inflateSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import type { ProjectData } from "../domain/project";
import { fingerprint } from "../storage/writingGroups";
import { lines, traceRange } from "../storage/chatEdits";
import type { Check, Source } from "../runtime/workbench";
import type { Library } from "./library";

export function localTime(date = new Date()) {
  const n = -date.getTimezoneOffset(),
    abs = Math.abs(n);
  return (
    new Date(date.getTime() + n * 60000).toISOString().slice(0, -1) +
    (n >= 0 ? "+" : "-") +
    String(Math.floor(abs / 60)).padStart(2, "0") +
    ":" +
    String(abs % 60).padStart(2, "0")
  );
}
const local = (value: unknown) => (value ? localTime(new Date(String(value))) : undefined);
export type Baseline = {
  at: string;
  through: number;
  docs: { id: string; revision: number; title: string }[];
  books: Record<string, string>;
  memory: Record<string, number>;
  story: number;
  notes: string;
  profile: number;
  epoch: number;
};

export class ChatSources {
  readonly base: Baseline;
  readonly books;
  readonly text = new Map<string, string[]>();
  readonly project: string;
  readonly details: string[] = [];
  private bookLines = new Map<string, { lines: string[]; times: Record<number, string | null>; at?: string }>();
  private bookSource(key: string, start: number) {
    let stored = this.bookLines.get(key);
    if (!stored) {
      const row = this.db
        .prepare("SELECT modified_at,paragraphs,paragraph_times FROM library_books WHERE project_id=? AND id=?")
        .get(this.project, key)!;
      stored = {
        lines: JSON.parse(String(row.paragraphs)),
        times: JSON.parse(String(row.paragraph_times ?? "{}")),
        at: local(row.modified_at)
      };
      this.bookLines.set(key, stored);
    }
    return {
      hash: fingerprint(stored.lines[start - 1] ?? null),
      at: Object.hasOwn(stored.times, start) ? local(stored.times[start]) : stored.at
    };
  }
  private checks = new Map<string, Check>();
  constructor(
    readonly db: DatabaseSync,
    readonly data: ProjectData,
    readonly library: Library,
    through: number,
    profile: number,
    at: string
  ) {
    const id = (this.project = data.project.id);
    this.books = library.list(id).books;
    this.base = {
      at,
      through,
      profile,
      epoch: Number(
        db.prepare("SELECT generation FROM project_memory_state WHERE project_id=?").get(id)?.generation ?? 0
      ),
      docs: data.documents.map((d) => ({
        id: d.id,
        revision: d.revision,
        title: data.project.manuscriptMode === "single" ? "正文" : d.title || "章节" + d.id.slice(0, 6)
      })),
      memory: Object.fromEntries(data.memory.files.map((f) => [f.path, f.revision])),
      books: Object.fromEntries(this.books.map((b) => [b.id, b.version])),
      story: data.storyInfo.revision,
      notes: fingerprint(data.annotations)
    };
    for (const d of data.documents) this.text.set(d.id, lines(d));
  }
  save() {
    for (const d of this.base.docs) {
      if (
        !this.db
          .prepare("SELECT 1 FROM chat_documents WHERE project_id=? AND document_id=? AND revision=?")
          .get(this.project, d.id, d.revision)
      )
        this.db
          .prepare("INSERT INTO chat_documents VALUES (?,?,?,?)")
          .run(this.project, d.id, d.revision, deflateSync(JSON.stringify(this.text.get(d.id))));
    }
  }
  ref(kind: Source["kind"], key = this.project, start?: number, end = start): Source {
    const b = this.base;
    if (kind === "正文") {
      const d = b.docs.find((x) => x.id === key)!;
      return {
        kind,
        key,
        start,
        end,
        version: String(d.revision),
        hash: fingerprint(this.text.get(key)!.slice(start! - 1, end))
      };
    }
    const version =
      kind === "资料"
        ? b.books[key]
        : kind === "记忆"
          ? b.epoch + "/" + b.memory[key]
          : kind === "画像"
            ? b.profile
            : kind === "故事"
              ? b.story
              : kind === "批注"
                ? b.notes
                : b.through;
    if (kind === "资料" && start)
      return { kind, key, start, end, version: String(version), ...this.bookSource(key, start) };
    if (kind === "记忆") {
      const file = this.data.memory.files.find((f) => f.path === key);
      return {
        kind,
        key,
        version: String(version),
        hash: fingerprint([file?.content, file?.claims]),
        at: local(file?.updatedAt)
      };
    }
    const at = kind === "资料" ? this.bookTime(key) : undefined;
    return { kind, key, start, end, version: String(version), at };
  }
  private bookTime(key: string) {
    return local(
      this.db.prepare("SELECT modified_at FROM library_books WHERE project_id=? AND id=?").get(this.project, key)
        ?.modified_at
    );
  }
  check = (s: Source): Check => {
    const key = JSON.stringify(s);
    if (!this.checks.has(key)) this.checks.set(key, this.resolve(s));
    return this.checks.get(key)!;
  };
  private resolve(s: Source): Check {
    const b = this.base,
      key = s.key;
    if (s.kind === "正文") {
      const d = b.docs.find((x) => x.id === key);
      if (!d) return { status: "revoked" };
      if (String(d.revision) === s.version) return { status: "current", start: s.start, end: s.end };
      const list = this.text.get(key)!;
      const trace = traceRange(this.db, key, Number(s.version), d.revision, s.start!, s.end!);
      if (!trace) return { status: "unknown" };
      const { start, end } = trace;
      if (fingerprint(list.slice(start - 1, end)) === s.hash) return { status: "current", start, end };
      if (end < start) return { status: "unknown", at: local(trace.at) };
      const now = list.slice(start - 1, end).join("\n");
      return { status: "changed", start, end, at: local(trace.at), now: now.length <= 350 ? now : undefined };
    }
    if (s.kind === "创作记录") return { status: this.text.has(key) ? "current" : "revoked" };
    if (
      (s.kind === "记忆" && (!b.memory[key] || !s.version.startsWith(b.epoch + "/"))) ||
      (s.kind === "资料" && !b.books[key])
    )
      return { status: "revoked" };
    const next = this.ref(s.kind, key, s.start, s.end);
    if (s.hash && next.hash === s.hash) return { status: "current", start: s.start, end: s.end };
    if (next.version === s.version) return { status: "current" };
    if (s.kind === "画像" || s.kind === "批注") return { status: "revoked" };
    return { status: "changed", at: next.at ?? (s.kind === "故事" ? local(this.data.storyInfo.updatedAt) : undefined) };
  }
  changes(old?: Baseline) {
    const b = this.base;
    if (!old) return ["现在 " + b.at];
    const changes: string[] = [];
    for (const id of new Set([...old.docs, ...b.docs].map((x) => x.id))) {
      const a = old.docs.find((x) => x.id === id),
        d = b.docs.find((x) => x.id === id);
      const label = (d ?? a)!.title + " [" + id + " " + (a?.revision ?? "无") + "→" + (d?.revision ?? "无") + "] ";
      if (a && d && a.title !== d.title) changes.push(label + "~章名");
      if (a?.revision === d?.revision) continue;
      const row =
        a &&
        this.db
          .prepare("SELECT body FROM chat_documents WHERE project_id=? AND document_id=? AND revision=?")
          .get(this.project, id, a.revision);
      if (a && !row) {
        changes.push(label + "旧版范围未知");
        continue;
      }
      const prev: string[] = row ? JSON.parse(inflateSync(row.body as Uint8Array).toString()) : [];
      const summary = diffText(prev, this.text.get(id) ?? [], (loc) => this.details.push(label + loc));
      if (summary) changes.push(label + summary);
    }
    for (const [field, name, unit] of [
      ["books", "资料库", "本"],
      ["memory", "Memory", "文件"]
    ] as const) {
      const a = old[field],
        d = b[field];
      const count = counts(
        Object.keys(d).filter((k) => !(k in a)).length,
        Object.keys(a).filter((k) => !(k in d)).length,
        Object.keys(a).filter((k) => k in d && d[k] !== a[k]).length
      );
      if (count) changes.push(name + " " + count + " " + unit);
    }
    if (old.notes !== b.notes) changes.push("批注 ~");
    if (old.story !== b.story) changes.push("故事信息 ~");
    if (
      this.db
        .prepare("SELECT 1 FROM writing_sessions WHERE project_id=? AND interrupted=1 AND ended>=? LIMIT 1")
        .get(this.project, Date.parse(old.at))
    )
      changes.push("创作记录中断，部分范围未知");
    return ["上一轮 " + old.at, "现在 " + b.at, ...(changes.length ? changes : ["无变化"])];
  }
}
function counts(add: number, del: number, change = 0) {
  return [add && "+" + add, del && "-" + del, change && "~" + change].filter(Boolean).join(" ");
}
export function diffText(before: string[], after: string[], detail?: (location: string) => void) {
  const clean = (s: string) => s.replace(/<\/?del>|[\r\n]/gu, "");
  const a = before.map(clean),
    b = after.map(clean);
  const fallback = () => "旧版 " + [...a.join("")].length + " 字 现版 " + [...b.join("")].length + " 字";
  const parts = diffArrays(a, b, { maxEditLength: 1000, timeout: 30 });
  if (!parts) return fallback();
  let i = 1,
    j = 1,
    add = 0,
    del = 0;
  const places: string[] = [];
  const deadline = Date.now() + 50;
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k];
    if (!p.added && !p.removed) {
      i += p.count;
      j += p.count;
      continue;
    }
    const removed = p.removed ? p.value : [],
      added = p.added ? p.value : parts[k + 1]?.added ? parts[++k].value : [];
    const first = added.length ? j : i,
      last = first + (added.length || removed.length) - 1;
    places.push((added.length ? "现" : "旧") + "第" + first + (first === last ? "" : "至" + last) + "段");
    const x = removed.join(""),
      y = added.join("");
    if (x.length + y.length > 40000 || Date.now() > deadline) return fallback();
    const chars = diffChars(x, y, { maxEditLength: 2000, timeout: 20 });
    if (!chars) return fallback();
    for (const c of chars) {
      if (c.added) add += c.count;
      if (c.removed) del += c.count;
    }
    i += removed.length;
    j += added.length;
  }
  for (const location of places) detail?.(location);
  return add || del
    ? counts(add, del) +
        " 字 " +
        places.slice(0, 6).join("、") +
        (places.length > 6 ? " 等" + places.length + "处" : "")
    : "";
}
