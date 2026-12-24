import { z } from "zod";
import { DomainError } from "../shared/domainError";

const id = z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const key = z.string().min(1).max(240);
const paragraph = z.strictObject({ kind: z.literal("paragraph"), documentId: key, paragraph: z.number().int().positive() });
const annotation = z.strictObject({ kind: z.literal("annotation"), id: key });
const story = z.strictObject({ kind: z.literal("story") });
const reference = z.discriminatedUnion("kind", [paragraph, annotation, story]);
const text = z.string().trim().min(1).max(1024);
const claim = z.strictObject({ text, sources: z.array(reference).min(1).max(12) });
export const claimInputs = z.array(claim).max(64);
export const reviewedClaims = z.array(claim.extend({
  sources: z.array(reference).max(12), reason: z.string().optional()
})).max(64);

const stamp = z.string().length(64);
const revision = z.number().int().nonnegative();
// Keep V17 files readable. Only the storage format knows about IDs, old readings and indirect sources.
const source = z.discriminatedUnion("kind", [
  paragraph.extend({ stamp, revision }), annotation.extend({ stamp }), story.extend({ revision }),
  z.strictObject({ kind: z.literal("ending"), stamp }),
  z.strictObject({ kind: z.literal("memory"), path: key, id, stamp })
]);
export const storedClaims = z.array(z.strictObject({
  id, text, sources: z.array(source).min(1).max(12),
  history: z.array(z.strictObject({ text, reason: z.string().trim().min(1).max(320), savedAt: z.iso.datetime() })).max(3).optional()
})).max(64);
export type MemoryClaim = z.infer<typeof storedClaims>[number];
export type ClaimInput = z.infer<typeof claim>;
export type MemorySource = MemoryClaim["sources"][number];

export function updateClaims(content: string, previous: MemoryClaim[] = [], updates: MemoryClaim[] = []) {
  const changes = new Map(updates.map(item => [item.text, item]));
  if (changes.size !== updates.length) throw new DomainError("memory-claim-duplicate", "同一句判断的来源请写在一起。");
  const result = previous.filter(item => content.includes(item.text)).map(item => {
    const replacement = changes.get(item.text);
    return replacement ? { ...item, sources: replacement.sources } : item;
  });
  for (const item of result) changes.delete(item.text);
  result.push(...changes.values());
  return result.length ? result : undefined;
}

export function validateClaims(content: string, claims: MemoryClaim[]) {
  const checked = storedClaims.safeParse(claims);
  if (!checked.success) throw new DomainError("memory-claim-limit", "请检查判断格式，每个主题最多保留 64 条带来源的判断。");
  for (const item of checked.data) {
    if (!content.includes(item.text) || content.indexOf(item.text) !== content.lastIndexOf(item.text)) {
      throw new DomainError("memory-claim-anchor", "带来源的原句必须在修改后的记忆里恰好出现一次，请引用更完整的句子。");
    }
  }
}
