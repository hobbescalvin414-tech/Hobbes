import { createHash } from "node:crypto";
import { projectManuscriptParagraphs } from "../domain/manuscript";
import { claimKey, orderedClaimKeys, type ClaimInput, type MemoryClaim, type MemorySource } from "../domain/memoryClaims";
import type { MemoryDirectorySnapshot } from "../domain/memoryFiles";
import { orderedDocuments, type ProjectData } from "../domain/project";
import { DomainError } from "../shared/domainError";
import { hobbesText } from "./projectContext/manuscript";
import type { CanonicalMessage, ToolContext } from "./types";

function stamp(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

type Reference = ClaimInput["sources"][number];
type Paragraphs = { revision: number; stamps: string[]; positions: Map<string, number> };

// Only record sources delivered to this invocation. Folding a tool result must not erase its provenance.
export class MemoryEvidence {
  private readonly seen = new Set<string>();
  private readonly ranges = new Map<string, [number, number][]>();
  private readonly annotations = new Set<string>();
  private readonly memories = new Map<string, string>();
  private readonly documents = new Map<string, Paragraphs>();
  private storyRead = false;
  private lastParagraph?: { documentId: string; number: number; stamp: string } | null;

  constructor(private readonly snapshot: ProjectData) {}

  includeStory() { this.storyRead = true; }

  observe(messages: readonly CanonicalMessage[]) {
    for (const message of messages) {
      if (this.seen.has(message.id)) continue;
      this.seen.add(message.id);
      if (message.role !== "tool" || message.status !== "ok") continue;
      const result = message.content.find(block => block.type === "json")?.value;
      if (!result || Array.isArray(result) || typeof result !== "object") continue;
      if (message.toolName === "read_story_info") this.storyRead = true;
      if (message.toolName === "read_memory_file" && typeof result.path === "string" && Array.isArray(result.claims)) {
        for (const item of result.claims) {
          if (item && typeof item === "object" && !Array.isArray(item) && typeof item.id === "string" && typeof item.text === "string") {
            this.memories.set(claimKey(result.path, item.id), stamp(item.text));
          }
        }
      }
      if (!Array.isArray(result.items)) continue;
      for (const item of result.items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        if (message.toolName === "read_annotations" && typeof item.id === "string") this.annotations.add(item.id);
        if (["read_full_manuscript", "read_chapter", "read_manuscript_range"].includes(message.toolName)
          && typeof item.documentId === "string" && typeof item.startParagraph === "number" && typeof item.endParagraph === "number") {
          const ranges = this.ranges.get(item.documentId) ?? [];
          ranges.push([item.startParagraph, item.endParagraph]);
          this.ranges.set(item.documentId, ranges);
        }
      }
    }
  }

  private paragraphs(id: string) {
    const cached = this.documents.get(id);
    if (cached) return cached;
    const document = this.snapshot.documents.find(d => d.id === id && d.projectId === this.snapshot.project.id);
    if (!document) return;
    const text = hobbesText(document);
    const positions = new Map<string, number>();
    const stamps = projectManuscriptParagraphs(document.content).map(p => {
      const hash = stamp(text.slice(p.startChar, p.endChar));
      positions.set(hash, positions.has(hash) ? 0 : p.number);
      return hash;
    });
    const result = { revision: document.revision, stamps, positions };
    this.documents.set(id, result);
    return result;
  }

  private ending() {
    if (this.lastParagraph !== undefined) return this.lastParagraph;
    for (const document of orderedDocuments(this.snapshot).reverse()) {
      const hashes = this.paragraphs(document.id)?.stamps;
      if (!hashes?.length) continue;
      const last = hashes.at(-1)!;
      // Identical repeated final lines count as progress, inserting unrelated earlier prose does not.
      const count = hashes.filter(hash => hash === last).length;
      this.lastParagraph = { documentId: document.id, number: hashes.length, stamp: stamp(JSON.stringify([document.id, last, count])) };
      return this.lastParagraph;
    }
    this.lastParagraph = null;
    return null;
  }

  private annotation(id: string) {
    const note = this.snapshot.annotations.find(n => n.id === id && n.projectId === this.snapshot.project.id);
    return note && stamp(JSON.stringify([note.documentId, note.kind, note.text, note.anchor.quote]));
  }

  resolve(source: Reference): MemorySource {
    switch (source.kind) {
      case "ending": {
        const end = this.ending();
        if (end && this.ranges.get(end.documentId)?.some(([first, last]) => first <= end.number && end.number <= last)) {
          return { kind: "ending", stamp: end.stamp };
        }
        throw new DomainError("memory-source-unread", "引用当前结尾前，请先读到最后一章的末段。");
      }
      case "paragraph": {
        const n = source.paragraph;
        if (!this.ranges.get(source.documentId)?.some(([start, end]) => n >= start && n <= end)) break;
        const doc = this.paragraphs(source.documentId);
        if (doc?.stamps[n - 1]) return { ...source, revision: doc.revision, stamp: doc.stamps[n - 1] };
        break;
      }
      case "story":
        if (this.storyRead) return { ...source, revision: this.snapshot.storyInfo.revision };
        break;
      case "annotation": {
        const hash = this.annotations.has(source.id) && this.annotation(source.id);
        if (hash) return { ...source, stamp: hash };
        break;
      }
      case "memory": {
        const hash = this.memories.get(claimKey(source.path, source.id));
        if (hash) return { ...source, stamp: hash };
      }
    }
    throw new DomainError("memory-source-unread", "来源无效或尚未读到。先读取相应正文段落、故事信息、批注或记忆文件，收到结果后再引用。");
  }

  private check(source: MemorySource, claims: Map<string, MemoryClaim>): { ref: Reference; reason?: string } {
    switch (source.kind) {
      case "ending":
        return { ref: { kind: "ending" }, reason: this.ending()?.stamp === source.stamp ? undefined : "已有后文或结尾发生变化" };
      case "paragraph": {
        const { documentId, paragraph } = source;
        const document = this.snapshot.documents.find(d => d.id === documentId && d.projectId === this.snapshot.project.id);
        if (document?.revision === source.revision) return { ref: { kind: source.kind, documentId, paragraph } };
        const doc = this.paragraphs(documentId);
        const located = doc?.positions.get(source.stamp);
        const ref = { kind: source.kind, documentId, paragraph: located || paragraph };
        if (!doc) return { ref, reason: "引用的章节已移出正文" };
        if (located === 0) return { ref, reason: "原段落有多个匹配位置" };
        return located ? { ref } : { ref, reason: "原第 " + paragraph + " 段已改写或删除" };
      }
      case "story":
        return { ref: { kind: source.kind }, reason: source.revision === this.snapshot.storyInfo.revision ? undefined : "故事信息已更新" };
      case "annotation":
        return { ref: { kind: source.kind, id: source.id }, reason: source.stamp === this.annotation(source.id) ? undefined : "批注已修改或删除" };
      case "memory": {
        const ref = { kind: source.kind, path: source.path, id: source.id };
        const key = claimKey(source.path, source.id);
        const target = claims.get(key);
        return { ref, reason: !target ? key + " 已移除" : stamp(target.text) !== source.stamp ? key + " 已改写" : undefined };
      }
    }
  }

  review(directory: MemoryDirectorySnapshot) {
    return this.analyze(directory).file;
  }

  analyze(directory: MemoryDirectorySnapshot) {
    const claims = new Map<string, MemoryClaim>();
    const affected = new Map<string, number>();
    const levels = new Map<string, number>();
    const reasons = new Map<string, string>();
    const visible = new Map<string, ClaimInput>();
    for (const file of directory.files) {
      for (const claim of file.claims ?? []) claims.set(claimKey(file.path, claim.id), claim);
    }
    // Process each source before its dependents, even with multiple upstream changes.
    for (const key of orderedClaimKeys(directory.files)) {
      const claim = claims.get(key)!;
      const causes = new Set<string>();
      let level = 0;
      const sources = claim.sources.map(source => {
        if (source.kind === "memory") {
          const parent = claimKey(source.path, source.id);
          if (reasons.has(parent)) {
            causes.add("依赖的 " + parent + " 需要复核");
            level = Math.max(level, levels.get(parent)! + 1);
          }
        }
        const { ref, reason } = this.check(source, claims);
        if (reason) causes.add(reason);
        return ref;
      });
      visible.set(key, { id: claim.id, text: claim.text, sources });
      if (causes.size) {
        levels.set(key, level);
        reasons.set(key, [...causes].join("。"));
        const parents = sources.flatMap(s => s.kind === "memory" ? [claimKey(s.path, s.id)] : []);
        for (const parent of new Set(parents)) affected.set(parent, (affected.get(parent) ?? 0) + 1);
      }
    }
    const fileReview = (path: string) => {
      const file = directory.files.find(item => item.path === path);
      const entries = file?.claims?.map(c => visible.get(claimKey(path, c.id))!) ?? [];
      const review = entries.flatMap(({ id }) => {
        const reason = reasons.get(claimKey(path, id));
        return reason ? [{ id, reason }] : [];
      });
      return { claims: entries, review };
    };
    const queue = [...reasons.keys()].map(key => ({
      key, level: levels.get(key)!, dependents: affected.get(key) ?? 0
    })).sort((a, b) => a.level - b.level || b.dependents - a.dependents || a.key.localeCompare(b.key));
    return {
      file: fileReview,
      queue: queue.length ? { total: queue.length, next: queue.slice(0, 8) } : undefined
    };
  }
}

export function bindClaims(inputs: ClaimInput[] | undefined, context: ToolContext): MemoryClaim[] | undefined {
  if (!inputs?.length) return;
  const evidence = context.memoryEvidence;
  if (!evidence) throw new DomainError("memory-no-snapshot", "本次任务没有可核对的来源，无法附加引用。");
  return inputs.map(item => ({ ...item, sources: item.sources.map(source => evidence.resolve(source)) }));
}
