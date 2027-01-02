import { z } from "zod";
import { manuscriptSelectionMatches, projectManuscript, projectManuscriptParagraphs, utf16OffsetToCodePointOffset, visitManuscriptText } from "./manuscript";
import { orderedDocuments, type ProjectData } from "./project";

const name = z.string().trim().min(1).max(120);
export const characterRequest = z.strictObject({
  projectId: z.string().min(1).max(500),
  name,
  aliases: z.array(name).max(30),
  perspective: z.enum(["self", "reading"]),
  moment: z.string().trim().max(300),
  until: z.strictObject({
    documentId: z.string().min(1).max(500),
    from: z.int().nonnegative(), to: z.int().positive(), quote: z.string().min(1)
  }).optional()
});
export type CharacterRequest = z.infer<typeof characterRequest>;

export const characterEvent = z.strictObject({
  piece: z.int().positive(),
  quote: z.string().trim().min(1).max(240),
  kind: z.enum(["witness", "action", "belief", "tell", "reader"]),
  actor: name,
  recipient: z.string().max(120),
  fact: z.int().positive(),
  happened: z.int(),
  learned: z.int()
});
export type CharacterEvent = z.infer<typeof characterEvent>;
export const characterPassage = z.strictObject({
  text: z.string().trim().min(1).max(2000),
  inference: z.boolean(),
  evidence: z.array(z.int().positive()).min(1).max(12)
});
export type CharacterPiece = { piece: number; chapter: number; paragraph: number; offset: number; text: string };

export function characterSnapshot(data: ProjectData, until?: CharacterRequest["until"]) {
  const documents: { id: string; revision: number; chapter: number; endParagraph: number; endChar: number }[] = [];
  const pieces: CharacterPiece[] = [];
  for (const document of orderedDocuments(data)) {
    const chapter = documents.length + 1;
    const content = document.content;
    const last = document.id === until?.documentId;
    // Maintain original paragraph numbers and character positions, even across struck text.
    const current: string[] = [];
    visitManuscriptText(content, (part, struck) => {
      for (const char of part) current.push(struck ? "" : char);
    });
    let endChar = current.length;
    if (last && until) {
      if (!manuscriptSelectionMatches(content, until)) throw new Error("选段已变化，请重新选择截止位置。");
      const projection = projectManuscript(content);
      endChar = utf16OffsetToCodePointOffset(projection.text, projection.proseMirrorToUtf16.get(until.to)!);
    }
    let endParagraph = 0;
    for (const p of projectManuscriptParagraphs(content)) {
      if (p.startChar >= endChar) break;
      endParagraph = p.number;
      const text = current.slice(p.startChar, Math.min(p.endChar, endChar)).filter(Boolean);
      for (let offset = 0; offset < text.length; offset += 1200) {
        const part = text.slice(offset, offset + 1200).join("");
        if (part.trim()) pieces.push({ piece: pieces.length + 1, chapter, paragraph: p.number, offset, text: part });
      }
    }
    documents.push({ id: document.id, revision: document.revision, chapter, endParagraph, endChar });
    if (last) break;
  }
  if (until && documents.at(-1)?.id !== until.documentId) throw new Error("截止章节已不可用。");
  if (!pieces.length) throw new Error("这个范围没有可读的正文。");
  return { pieces, documents, structureRevision: data.project.structureRevision, capturedAt: new Date().toISOString() };
}

export function verifyCharacterEvent(event: CharacterEvent, delivered: ReadonlyMap<number, CharacterPiece>) {
  const piece = delivered.get(event.piece);
  if (!piece || event.learned < event.happened) return;
  let index = piece.text.indexOf(event.quote);
  if (index < 0 || index !== piece.text.lastIndexOf(event.quote)) return;
  // Keep an explicit negation attached to the same actor's next action.
  // Never expand to another sentence, an object, or a narrator's explanation.
  const before = piece.text.slice(0, index);
  const clause = before.split(/[。！？\n]/u).at(-1) ?? "";
  const denial = clause.match(/(?:没有|并未|未曾|没能|未能|没|未|不曾|并不)$/u);
  if (denial) index -= denial[0].length;
  if (event.kind === "action" && /^(?:她|他|我|它)(?:没有|没|未曾|并未|未)[\p{Script=Han}]{1,3}，$/u.test(clause)
    && !/知|觉|想|料|发现|意识/u.test(clause)) index -= clause.length;
  const quote = piece.text.slice(index, piece.text.indexOf(event.quote) + event.quote.length);
  return { ...event, quote, chapter: piece.chapter, paragraph: piece.paragraph, offset: piece.offset + [...piece.text.slice(0, index)].length };
}
export type LocatedEvent = NonNullable<ReturnType<typeof verifyCharacterEvent>>;

// At one story instant every transfer reads the previous instant's knowledge.
// A mistaken belief never proves a fact for another person.
export function traceCharacter(events: LocatedEvent[], person: string, asOf: number) {
  const learned = new Map<string, number[]>();
  const paths = new Map<LocatedEvent, number[]>();
  const key = (actor: string, fact: number) => JSON.stringify([actor, fact]);
  const sorted = events.filter(e => e.learned <= asOf).sort((a, b) => a.learned - b.learned);
  for (let i = 0; i < sorted.length;) {
    const time = sorted[i].learned;
    const updates = new Map<string, number[]>();
    for (; i < sorted.length && sorted[i].learned === time; i++) {
      const event = sorted[i];
      if (event.kind === "reader") continue;
      const transfer = event.kind === "tell";
      const source = transfer ? learned.get(key(event.actor, event.fact)) : [];
      if (!source) continue;
      const who = transfer ? event.recipient : event.actor;
      const path = [...source, events.indexOf(event)];
      if (event.kind === "witness" || transfer) updates.set(key(who, event.fact), path);
      if (who === person || event.actor === person) paths.set(event, path);
    }
    for (const [id, path] of updates) learned.set(id, path);
  }
  return paths;
}

export type CharacterReport = {
  id: string;
  projectId: string;
  createdAt: string;
  request: Omit<CharacterRequest, "until"> & { limited: boolean };
  source: Omit<ReturnType<typeof characterSnapshot>, "pieces">;
  asOf: number;
  events: LocatedEvent[];
  evidence: { event: number; path: number[]; readerOnly: boolean }[];
  passages: z.infer<typeof characterPassage>[];
  provenance: { extraction: string; writing: string; audit?:string; provider: string; model: string };
};
export type CharacterResult = { report: CharacterReport; saved: boolean };
