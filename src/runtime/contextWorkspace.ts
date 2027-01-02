import { parentLinks } from "./workbench";
import { numberedParts } from "./projectContext/readTools";
import type { JsonObject, JsonValue } from "../shared/json";
import { collectSourceVersions, completeToolRounds, type ContextCompactionManifest } from "./contextCompaction";
import type { ContextOperation } from "./contextTool";
import { estimateTokens } from "./projectContext/data";
import type { AuthorityClass, CanonicalMessage, ToolCallBlock, ToolResultMessage } from "./types";

type Material = {
  id: string;
  bodyId: string;
  call: ToolCallBlock;
  result: ToolResultMessage;
  authority: AuthorityClass;
  tokens: number;
};
type Folder = {
  id: string;
  title: string;
  description?: string;
  summary: string;
  summaryOnly?: true;
  children: string[];
  depth: number;
  tokens: number;
};
type View = {
  materials: Map<string, Material>;
  folderCount: number;
  folders: Map<string, Folder>;
  // A visible body lives in exactly one message, native, expanded, or reorganized.
  visible: Map<string, string>;
  open: Map<string, string>;
  directory?: string;
};

function number(prefix: string, size: number) {
  return prefix + String(size + 1).padStart(2, "0");
}

function original(m: Material): JsonObject {
  return {
    id: m.id, tool: m.result.toolName, callId: m.result.callId,
    input: m.call.parsedInput ?? m.call.rawInput, status: m.result.status,
    result: [...m.result.content], authority: m.authority, sourceVersions: [...collectSourceVersions(m.result)]
  };
}

function parents(view: View) {
  const parent = new Map<string, string>();
  for (const [id,links] of parentLinks(view.folders.values())) {
    if (view.folders.has(id)) parent.set(id, links.at(-1)!);
  }
  return parent;
}

function label(folder: Folder, level: number): JsonObject {
  const { children, ...fields } = folder;
  return { ...fields, level, childCount: children.length };
}

function index(m: Material, level: number): JsonObject {
  const input = JSON.stringify(m.call.parsedInput ?? m.call.rawInput);
  return {
    id: m.id, level, depth: 0, tokens: m.tokens, tool: m.result.toolName,
    inputPreview: input.length > 180 ? input.slice(0, 180) + "…" : input,
    sourceVersions: [...collectSourceVersions(m.result)]
  };
}

export class ContextWorkspace {
  private materialCount = 0;
  private view: View = { materials: new Map(), folderCount: 0, folders: new Map(), visible: new Map(), open: new Map() };
  private readonly bodies = new Set<string>();

  constructor(private readonly nextId: () => string, private readonly fixedCount: number) {}

  // Only the model-facing copy gets a label. Keep the original typed result intact.
  register(call: ToolCallBlock, result: ToolResultMessage, authority: AuthorityClass): ToolResultMessage {
    const id = number("M", this.materialCount++);
    const bodyId = this.nextId();
    this.bodies.add(bodyId);
    const tokens = estimateTokens(JSON.stringify(result.content)) + estimateTokens(JSON.stringify(call.rawInput));
    this.view.materials.set(id, { id, bodyId, call, result, tokens, authority });
    this.view.visible.set(id, result.id);
    return { ...result, content: [{ type: "text", text: "[" + id + "]" }, ...result.content] };
  }

  private readonly received = new Map<string, number>();
  private delivery = 0;

  delivered(messages: readonly CanonicalMessage[]) {
    const present = new Set(messages.map(m => m.id));
    const delivery = ++this.delivery;
    for (const [id, location] of this.view.visible) {
      if (present.has(location) && !this.received.has(id)) this.received.set(id, delivery);
    }
  }

  // Render from originals each time so evictions, reparenting and discards cannot leave stale links.
  reuse(messages: readonly CanonicalMessage[], view = this.view): CanonicalMessage[] {
    const present = new Set(messages.map(m => m.id));
    const native = new Map<string, ToolResultMessage>();
    const seen = new Map<string, { id: string; location: string; visible: boolean }>();
    const parent = parents(view);
    const paths = (id: string) => [...view.folders.values()].filter(f => f.children.includes(id)).map(f => {
      const path = [f.id];
      while (parent.has(path[0])) path.unshift(parent.get(path[0])!);
      return path.join("/");
    });
    const ranges: { documentId: string; revision: number; start: number; end: number; id: string }[] = [];
    for (const m of view.materials.values()) {
      const location = view.visible.get(m.id);
      const visible = !!location && present.has(location);
      const direct = visible && location === m.result.id;
      if (m.authority !== "manuscript" || m.result.status !== "ok") continue;
      const value = m.result.content.find(b => b.type === "json")?.value;
      if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.items)) continue;
      let changed = false;
      const hints = new Map<string, JsonObject>();
      const input = m.call.parsedInput;
      const query = m.result.toolName === "search_manuscript" && input && typeof input === "object"
        && "query" in input && typeof input.query === "string" ? input.query.trim() : "";
      const terms = query && input && typeof input==="object" && "relatedTerms" in input && Array.isArray(input.relatedTerms)
        ? input.relatedTerms.filter((s):s is string=>typeof s==="string" && s.length>=2) : [];
      const items = value.items.map(item => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        if (typeof item.startParagraph !== "number" || typeof item.endParagraph !== "number" ||
            typeof item.documentId !== "string" || typeof item.revision !== "number") return item;
        // Suggest folders only from already delivered readings of the same
        // authorized chapter and version. Search hits never become full readings.
        if (direct && query && hints.size < 3) {
          for (const range of ranges) {
            if (range.documentId !== item.documentId || range.revision !== item.revision) continue;
            const overlap = range.start <= item.endParagraph && range.end >= item.startParagraph;
            for (const path of paths(range.id)) {
              const folder = view.folders.get(path.split("/").at(-1)!)!;
              const label = [folder.title, folder.description, folder.summary].join(" ");
              if (!overlap && (query.length < 2 || !label.includes(query))) continue;
              hints.set(path, { path, title: folder.title, reason: overlap ? "命中位置在本目录已读段落内" : "目录文字含检索词" });
              if (hints.size === 3) break;
            }
            if (hints.size === 3) break;
          }
        }
        const numbered = numberedParts.get(item);
        if (!numbered) return item;
        const { parts, keys } = numbered;
        if (this.received.has(m.id)) ranges.push({ documentId: item.documentId, revision: item.revision,
          start: item.startParagraph, end: item.endParagraph, id: m.id });
        const display = [...parts];
        const references = new Map<string, JsonObject>();
        for (let i = 2; i < parts.length; i += 3) {
          const key = keys[(i - 2) / 3];
          const prior = seen.get(key);
          if (direct && prior && this.received.get(prior.id) !== this.received.get(m.id)) {
            if (prior.visible) display[i] = "↪" + prior.id;
            if (!references.has(prior.id)) references.set(prior.id, { location: prior.location, paths: paths(prior.id) });
          }
          if (this.received.has(m.id) && !prior?.visible) seen.set(key, { id: m.id, visible,
            location: !visible ? "原文已在本次结果恢复" : location === m.bodyId ? "已整理上下文" : "增量上下文" });
        }
        if (!references.size) return item;
        changed = true;
        return { ...item, text: display.join(""), relatedMaterials: Object.fromEntries(references) };
      });
      // A failed verbatim search may still locate a relevant folder. Restrict it
      // to the exact document revisions checked by this search, even with no hits.
      if (direct && query && Array.isArray(value.sourceVersions)) {
        const allowed = new Set(value.sourceVersions.flatMap(v=>v && typeof v==="object" && !Array.isArray(v) &&
          v.source==="manuscript" ? [JSON.stringify([v.id,v.revision])] : []));
        const words = [query,...terms,...query.split(/[\s，。！？、,;]+/u)].filter(w=>w.length>=2);
        for (const range of ranges) {
          if (hints.size>=3) break;
          if (!allowed.has(JSON.stringify([range.documentId,range.revision]))) continue;
          for (const path of paths(range.id)) {
            if (hints.has(path)) continue;
            const folder = view.folders.get(path.split("/").at(-1)!)!;
            const label = [folder.title,folder.description,folder.summary].join(" ").toLowerCase();
            const word = words.find(w=>label.includes(w.toLowerCase()));
            if (word) hints.set(path,{path,title:folder.title,reason:"目录提及相关词“"+word.slice(0,40)+"”"});
            if (hints.size>=3) break;
          }
        }
      }
      if (direct) native.set(m.result.id, { ...m.result, content: [
        { type: "text", text: "[" + m.id + "]" },
        ...m.result.content.map(b => b.type === "json" && (changed || hints.size)
          ? { ...b, value: { ...value, items, ...(hints.size ? { relatedFolders: [...hints.values()] } : {}) } } : b)
      ] });
    }
    return messages.map(m => native.get(m.id) ?? m);
  }

  isRetainedBody(message: CanonicalMessage) {
    return this.bodies.has(message.id);
  }

  recoveryIndex(removed: ReadonlySet<string>) {
    const grouped = new Set([...this.view.folders.values()].flatMap(folder => folder.children));
    return [...this.view.materials.values()].flatMap(m => {
      const location = this.view.visible.get(m.id);
      if (grouped.has(m.id) || (location && !removed.has(location))) return [];
      return [index(m, 1)];
    });
  }

  afterCompaction(messages: readonly CanonicalMessage[]) {
    const remaining = new Set(messages.map(message => message.id));
    for (const map of [this.view.visible, this.view.open]) {
      for (const [id, location] of map) if (!remaining.has(location)) map.delete(id);
    }
  }

  get activeIds() { return [...this.view.visible.keys()]; }

  // Last resort on physical overflow. Only bodies the working model already saw can leave.
  parkDelivered(messages: readonly CanonicalMessage[]) {
    const latest = completeToolRounds(messages).at(-1);
    const protectedIds = new Set(latest?.resultIndexes.map(i => messages[i].id));
    const operations: ContextOperation[] = [];
    for (const [id, location] of this.view.visible) {
      if (!protectedIds.has(location)) operations.push({ op: "evict", id });
    }
    return operations.length ? this.plan(messages, operations) : undefined;
  }

  // Stage all mutations against a private view. No material bodies are copied.
  plan(messages: readonly CanonicalMessage[], operations: ContextOperation[], resultId?: string) {
    const draft: View = {
      ...this.view, folders: new Map(this.view.folders), materials: new Map(this.view.materials),
      visible: new Map(this.view.visible), open: new Map(this.view.open)
    };
    const touched = new Set<string>();
    const output: JsonValue[] = [];
    let expanding = false;
    for (const operation of operations) {
      if (operation.op === "expand") {
        if (!resultId) throw new Error("专项整理期间不能展开材料。");
        expanding = true;
        output.push(this.expand(draft, operation.id, resultId));
        continue;
      }
      if (expanding) throw new Error("请先整理再展开。");
      if (operation.op === "fold" || operation.op === "discard") {
        const folder = this.fold(draft, operation, touched);
        output.push({ op: operation.op, id: folder.id });
      } else if (operation.op === "summarize") {
        const folder = draft.folders.get(operation.id);
        if (!folder) throw new Error("摘要需要已有的 F 编号。");
        draft.folders.set(folder.id, { ...folder, summary: operation.summary });
        touched.add(folder.id);
        output.push({ op: operation.op, id: folder.id });
      } else {
        if (!draft.materials.has(operation.id)) throw new Error("移出需要已有的 M 编号。");
        draft.visible.delete(operation.id);
        touched.add(operation.id);
        output.push({ op: operation.op, id: operation.id });
      }
    }
    const next = touched.size ? this.rebuild(messages, draft, touched) : [...messages];
    return { messages: this.reuse(next, draft), output, commit: () => { this.view = draft; },
      render: (candidate: readonly CanonicalMessage[]) => this.reuse(candidate, draft) };
  }

  private fold(view: View, op: Extract<ContextOperation, { op: "fold" | "discard" }>, touched: Set<string>) {
    let folder: Folder;
    if ("id" in op) {
      const existing = view.folders.get(op.id);
      if (!existing) throw new Error("收起需要已有的 F 编号。");
      if (existing.summaryOnly) throw new Error("此节点仅剩摘要，无需收起。");
      folder = existing;
    } else {
      const parent = parents(view);
      if (new Set(op.ids).size !== op.ids.length) throw new Error("同一目录中不能有重复子项。");
      let depth = 0;
      let tokens = 0;
      for (const id of op.ids) {
        const child = view.folders.get(id);
        const material = view.materials.get(id);
        if (!child && !material) throw new Error("只能折叠已读材料或已有目录。");
        if (parent.has(id)) throw new Error("目录只能有一个上级，请选择顶层 F 编号。");
        depth = Math.max(depth, 1 + (child?.depth ?? 0));
        tokens += child?.tokens ?? material!.tokens;
      }
      // New parents can only point at existing roots, so cycles cannot be created.
      folder = {
        id: number("F", view.folderCount++), children: op.ids, title: op.title,
        ...(op.op === "fold" ? { description: op.description } : {}), summary: op.summary, depth, tokens
      };
      view.folders.set(folder.id, folder);
    }
    const keep = new Set(op.op === "fold" ? op.keep : []);
    const members = new Set<string>();
    const close = (id: string) => {
      members.add(id);
      touched.add(id);
      const branch = view.folders.get(id);
      if (branch) {
        view.open.delete(id);
        branch.children.forEach(close);
      } else if (!keep.has(id)) view.visible.delete(id);
    };
    close(folder.id);
    for (const id of keep) {
      if (!view.materials.has(id) || !members.has(id) || !view.visible.has(id)) {
        throw new Error("keep 只能保留本次折叠中可见的材料，请用 expand 回读其他材料。");
      }
    }
    if (op.op === "discard") {
      // Never silently remove a shared original from an unrelated branch.
      for (const other of view.folders.values()) {
        if (!members.has(other.id) && other.children.some(id => members.has(id))) {
          throw new Error("材料仍被 " + other.id + " 引用。请保留原文，或一起选择所有相关顶层目录。");
        }
      }
      for (const id of members) {
        view.materials.delete(id);
        view.folders.delete(id);
      }
      folder = { ...folder, children: [], depth: 0, tokens: 0, summaryOnly: true };
      view.folders.set(folder.id, folder);
    }
    return folder;
  }

  private expand(view: View, id: string, resultId: string): JsonObject {
    const folder = view.folders.get(id);
    if (folder) {
      if (folder.summaryOnly) throw new Error("此节点仅保留摘要，原文已从本次任务移除，无法展开。");
      const parent = parents(view);
      let level = 1;
      for (let p = parent.get(id); p; p = parent.get(p)) level++;
      view.open.set(id, resultId);
      return {
        ...label(folder, level),
        children: folder.children.map(key => {
          const child = view.folders.get(key);
          return child ? label(child, level + 1) : index(view.materials.get(key)!, level + 1);
        })
      };
    }
    const m = view.materials.get(id);
    if (!m) throw new Error("未找到可展开的编号。");
    const location = view.visible.get(id);
    if (location) return { id, location: location === m.bodyId ? "已整理上下文" : "增量上下文" };
    view.visible.set(id, resultId);
    return original(m);
  }

  private rebuild(messages: readonly CanonicalMessage[], draft: View, touched: Set<string>): CanonicalMessage[] {
    const locations = new Set([...touched].map(id => this.view.visible.get(id) ?? this.view.open.get(id)));
    const removed = new Set<string>();
    const rounds = completeToolRounds(messages);
    const boundary = rounds.findLastIndex(round => round.resultIndexes.some(i => locations.has(messages[i].id)));
    for (const round of rounds.slice(0, boundary + 1)) {
      for (const i of round.indexes) removed.add(messages[i].id);
    }
    for (const location of locations) {
      if (location && !removed.has(location) && location !== this.view.directory && !this.bodies.has(location)) {
        throw new Error("工具轮次不完整，保留原上下文。");
      }
    }
    const directory = this.nextId();
    draft.directory = directory;
    for (const [id, location] of draft.open) {
      if (removed.has(location) || location === this.view.directory) draft.open.set(id, directory);
    }
    const parent = parents(draft);
    const grouped = new Set([...draft.folders.values()].flatMap(f => f.children));
    const entry = (id: string, level: number): JsonObject => {
      const folder = draft.folders.get(id);
      if (!folder) return index(draft.materials.get(id)!, level);
      const item = label(folder, level);
      if (draft.open.get(id) === directory) item.children = folder.children.map(key => entry(key, level + 1));
      return item;
    };
    const roots = [...draft.folders.keys()].filter(id => !parent.has(id)).map(id => entry(id, 1));
    const bodies: CanonicalMessage[] = [];
    for (const m of draft.materials.values()) {
      const location = draft.visible.get(m.id);
      if (location && (removed.has(location) || location === m.bodyId)) {
        draft.visible.set(m.id, m.bodyId);
        bodies.push({
          id: m.bodyId, role: "user",
          content: [{ type: "text", text: JSON.stringify({ contextKind: "retained-tool-result", level: 1, depth: 0, ...original(m) }) }]
        });
      } else if (!location && !grouped.has(m.id)) roots.push(index(m, 1));
    }
    const tail = messages.slice(this.fixedCount).filter(m =>
      !removed.has(m.id) && m.id !== this.view.directory && !this.bodies.has(m.id)
    ).map(m => {
      // A previous emergency compaction can still advertise a discarded M or preview its result.
      if (m.role !== "context-summary" || draft.materials.size === this.view.materials.size) return m;
      const manifest: ContextCompactionManifest = JSON.parse(m.content[0].text);
      const dropped = new Set([...this.view.materials.values()].filter(item => !draft.materials.has(item.id))
        .map(item => item.result.id));
      manifest.materialIndex = manifest.materialIndex?.filter(item => draft.materials.has(String(item.id)));
      for (const round of manifest.rounds) {
        round.toolResults = round.toolResults.filter(item => !dropped.has(item.resultMessageId));
      }
      return { ...m, content: [{ type: "text" as const, text: JSON.stringify(manifest) }] };
    });
    const listing: CanonicalMessage = {
      id: directory, role: "user", content: [{ type: "text", text: JSON.stringify({
        contextKind: "context-directory", authority: "ai-inference", roots
      }) }]
    };
    return [...messages.slice(0, this.fixedCount), listing, ...bodies, ...tail];
  }
}
