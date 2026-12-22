import { z } from "zod";
import { DomainError } from "../shared/domainError";

const id = z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const key = z.string().min(1).max(240);
const paragraph = z.strictObject({ kind: z.literal("paragraph"), documentId: key, paragraph: z.number().int().positive() });
const annotation = z.strictObject({ kind: z.literal("annotation"), id: key });
const story = z.strictObject({ kind: z.literal("story") });
const memory = z.strictObject({ kind: z.literal("memory"), path: key, id });
export const sourceInput = z.discriminatedUnion("kind", [paragraph, annotation, story, memory]);
const stamp = z.string().length(64);
const revision = z.number().int().nonnegative();
const source = z.discriminatedUnion("kind", [
  paragraph.extend({ stamp, revision }), annotation.extend({ stamp }), story.extend({ revision }), memory.extend({ stamp })
]);
const claim = z.strictObject({
  id, text: z.string().trim().min(1).max(1024), sources: z.array(sourceInput).min(1).max(12)
});
export const claimInputs = z.array(claim).max(64);
export const storedClaims = z.array(claim.extend({ sources: z.array(source).min(1).max(12) })).max(64);
export type MemoryClaim = z.infer<typeof storedClaims>[number];
export type ClaimInput = z.infer<typeof claim>;
export type MemorySource = MemoryClaim["sources"][number];

export function claimKey(path: string, id: string) {
  return path + "#" + id;
}

// A claim is anchored by a unique literal excerpt of the topic Markdown.
export function updateClaims(content: string, previous: MemoryClaim[] = [], updates: MemoryClaim[] = []) {
  const changed = new Set(updates.map(item => item.id));
  if (changed.size !== updates.length) throw new DomainError("memory-claim-id", "同一文件中的判断编号必须唯一。");
  const result = previous.filter(item => !changed.has(item.id) && content.includes(item.text)).concat(updates);
  if (!result.length) return undefined;
  const checked = storedClaims.safeParse(result);
  if (!checked.success) throw new DomainError("memory-claim-limit", "请检查判断格式，每个主题最多保留 64 条带来源的判断。");
  for (const item of checked.data) {
    if (!content.includes(item.text) || content.indexOf(item.text) !== content.lastIndexOf(item.text)) {
      throw new DomainError("memory-claim-anchor", "判断 " + item.id + " 的引文必须在修改后的记忆里恰好出现一次。");
    }
  }
  return checked.data;
}

export function validateClaimLinks(files: readonly { path: string; claims?: MemoryClaim[] }[]) {
  const links = new Map<string, string[]>();
  for (const file of files) {
    for (const claim of file.claims ?? []) {
      links.set(claimKey(file.path, claim.id), claim.sources.flatMap(ref =>
        ref.kind === "memory" ? [claimKey(ref.path, ref.id)] : []));
    }
  }
  // Remove nodes with no remaining prerequisites. Missing links survive as review items.
  const counts = new Map<string, number>();
  const children = new Map<string, string[]>();
  const queue: string[] = [];
  for (const [key, parents] of links) {
    const present = parents.filter(parent => links.has(parent));
    counts.set(key, present.length);
    if (!present.length) queue.push(key);
    for (const parent of present) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent)!.push(key);
    }
  }
  for (const key of queue) {
    for (const child of children.get(key) ?? []) {
      const remaining = counts.get(child)! - 1;
      counts.set(child, remaining);
      if (!remaining) queue.push(child);
    }
  }
  if (queue.length !== links.size) throw new DomainError("memory-claim-cycle", "记忆判断之间存在循环引用，请改用直接证据。");
}
