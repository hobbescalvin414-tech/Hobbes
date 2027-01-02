import { pairs } from "../storage/chat";
import { z } from "zod";
import type { Workbench, Source, Entry } from "../runtime/workbench";
import type { ChatSources } from "./chatSources";

export const querySchema = z.strictObject({
  query: z.string().max(300),
  role: z.enum(["user", "assistant", "tool", "summary"]).optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  documentId: z.string().optional(),
  paragraph: z.int().positive().optional(),
  folder: z.string().optional(),
  offset: z.int().nonnegative().optional()
});
type Query = z.infer<typeof querySchema>;

export function hints(
  bench: Workbench,
  text: string,
  visible: Set<string>,
  attachment: Source | undefined,
  source: ChatSources
) {
  const phrases = text.split(/[，。！？、\s「」“”]/u).filter((w) => w.length >= 5);
  const hits: { id: string; role: Entry["role"]; path: string[] | undefined }[] = [];
  const terms = phrases
    .slice(0, 8)
    .map((w) => pairs(w.slice(0, 32)).join(" AND "))
    .filter(Boolean);
  const exact = new Set(
    terms.length
      ? source.db
          .prepare(
            `SELECT i.id FROM chat_index i JOIN chat_turns t ON t.id=i.turn_id WHERE t.project_id=? AND i.rowid IN (SELECT rowid FROM chat_terms WHERE chat_terms MATCH ?) ORDER BY t.seq DESC LIMIT 60`
          )
          .all(source.project, terms.map((w) => "(" + w + ")").join(" OR "))
          .map((row) => row.id)
      : []
  );
  if (!exact.size && !attachment?.hash) return hits;
  for (const e of [...bench.entries.values()].reverse()) {
    if (visible.has(e.id) || e.stub) continue;
    if (
      !(exact.has(e.id) && phrases.some((w) => e.text.includes(w))) &&
      !(attachment?.hash && e.refs.some((s) => s.key === attachment.key && s.hash === attachment.hash))
    )
      continue;
    if (bench.archived(e.id) || bench.state(e.id).stale) continue;
    hits.push({ id: e.id, role: e.role, path: bench.paths(e.id)[0]?.slice(-2) });
    if (hits.length === 3) break;
  }
  return hits;
}

function cosine(a: number[], b: number[]) {
  const dot = (x: number[], y: number[]) => x.reduce((n, v, i) => n + v * y[i], 0);
  return dot(a, b) / (Math.sqrt(dot(a, a) * dot(b, b)) || 1);
}

export async function searchContext(source: ChatSources, bench: Workbench, q: Query, signal: AbortSignal) {
  const words = q.query.toLowerCase().trim().split(/\s+/u).filter(Boolean);
  const parts = words.flatMap((w) => (w.length > 2 ? [...w].slice(1).map((c, i) => w[i] + c) : []));
  const terms = words.flatMap(pairs);
  const indexed = terms.length > 0 && words.every((w) => [...w].length > 1);
  const candidates = source.db
    .prepare(
      `SELECT i.id FROM chat_index i JOIN chat_turns t ON t.id=i.turn_id
    WHERE t.project_id=? AND (? IS NULL OR i.role=?)
      ${indexed ? "AND i.rowid IN (SELECT rowid FROM chat_terms WHERE chat_terms MATCH ?)" : ""} ORDER BY t.seq DESC`
    )
    .all(source.project, q.role ?? null, q.role ?? null, ...(indexed ? [terms.join(" OR ")] : []))
    .map((r) => String(r.id));
  const access = source.library.chatService(source.project);
  if (access && indexed) {
    const more = source.db
      .prepare(
        "SELECT i.id FROM chat_index i JOIN chat_turns t ON t.id=i.turn_id WHERE t.project_id=? AND i.role!='tool' AND (? IS NULL OR i.role=?) ORDER BY t.seq DESC LIMIT 24"
      )
      .all(source.project, q.role ?? null, q.role ?? null);
    for (const e of more) if (!candidates.includes(String(e.id))) candidates.push(String(e.id));
  }
  if (!q.role || q.role === "summary") candidates.push(...bench.view.folders.map((f) => f.id));
  const rows = [];
  for (const id of candidates) {
    const state = bench.state(id);
    if (state.blocked) continue;
    const e = bench.entries.get(id),
      f = bench.folder(id);
    if (e?.stub || (!e && !f)) continue;
    const at = e?.at ?? f!.at;
    if ((q.since && Date.parse(at) < Date.parse(q.since)) || (q.until && Date.parse(at) > Date.parse(q.until)))
      continue;
    const paths = bench.paths(id);
    if (q.folder && !paths.some((p) => p.includes(q.folder!))) continue;
    if (
      (q.documentId || q.paragraph) &&
      !e?.refs.some(
        (s) =>
          s.kind === "正文" &&
          (!q.documentId || s.key === q.documentId) &&
          (!q.paragraph || (s.start! <= q.paragraph && s.end! >= q.paragraph))
      )
    )
      continue;
    const text = e?.text ?? [f!.title, f!.summary, f!.note].join(" ");
    const lower = text.toLowerCase();
    const found = words.filter((w) => lower.includes(w)),
      fragments = parts.filter((w) => lower.includes(w));
    const score = !words.length
      ? 1
      : found.length
        ? 2 + found.length / words.length
        : fragments.length / (parts.length || 1);
    const start = Math.max(0, lower.indexOf(found[0] ?? fragments[0] ?? "") - 32);
    if (state.stale && f) continue;
    rows.push({
      id,
      score,
      body: state.stale ? "" : text,
      role: e?.role ?? "summary",
      at,
      paths,
      versions: e?.refs ?? f?.versions,
      status: state.marker || undefined,
      snippet: state.stale ? "当时版本，按编号回读" : text.slice(start, start + 100)
    });
  }

  if (words.length && access && rows.length) {
    const sample = rows.filter((r) => r.body && !r.score && r.role !== "tool").slice(0, 24);
    if (sample.length)
      try {
        const [query, ...vectors] = await access.service.embed(
          [q.query, ...sample.map((r) => r.body.slice(0, 512))],
          AbortSignal.any([signal, access.signal])
        );
        if (!access.signal.aborted)
          sample.forEach((r, i) => {
            const n = cosine(query, vectors[i]);
            if (n > 0.65) r.score = n;
          });
      } catch {
        signal.throwIfAborted();
      }
  }
  const seen = new Set<string>();
  return rows
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .filter((r) => {
      const key =
        r.role === "tool" && Array.isArray(r.versions) && r.versions.length ? JSON.stringify(r.versions) : r.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(q.offset ?? 0, (q.offset ?? 0) + 8)
    .map((r) => ({ ...r, body: undefined, score: undefined }));
}
