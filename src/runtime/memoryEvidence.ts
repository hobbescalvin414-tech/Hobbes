import { createHash, randomUUID } from "node:crypto";
import { projectManuscriptParagraphs } from "../domain/manuscript";
import type { ClaimInput, MemoryClaim, MemorySource } from "../domain/memoryClaims";
import type { ProjectData } from "../domain/project";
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
  private readonly documents = new Map<string, Paragraphs>();
  private storyRead = false;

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

  private annotation(id: string) {
    const note = this.snapshot.annotations.find(n => n.id === id && n.projectId === this.snapshot.project.id);
    return note && stamp(JSON.stringify([note.documentId, note.kind, note.text, note.anchor.quote]));
  }

  resolve(source: Reference): MemorySource {
    switch (source.kind) {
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
    }
    throw new DomainError("memory-source-unread", "来源无效或尚未读到。先读取相应正文段落、故事信息或批注，收到结果后再引用。");
  }

  private check(source: MemorySource): { ref?: Reference; reason?: string } {
    switch (source.kind) {
      case "memory":
      case "ending":
        return { reason: "旧版间接依据，请核对原始材料" };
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
    }
  }

  review(claims: readonly MemoryClaim[]) {
    return claims.map(({ text, sources }) => {
      const checked = sources.map(source => this.check(source));
      const reasons = checked.flatMap(item => item.reason ? [item.reason] : []);
      return {
        text, sources: checked.flatMap(item => item.ref ? [item.ref] : []),
        ...(reasons.length ? { reason: [...new Set(reasons)].join("。") } : {})
      };
    });
  }
}

export function bindClaims(inputs: ClaimInput[] | undefined, context: ToolContext): MemoryClaim[] | undefined {
  if (!inputs?.length) return;
  const evidence = context.memoryEvidence;
  if (!evidence) throw new DomainError("memory-no-snapshot", "本次任务没有可核对的来源，无法附加引用。");
  return inputs.map(item => ({ id: randomUUID(), text: item.text, sources: item.sources.map(source => evidence.resolve(source)) }));
}
