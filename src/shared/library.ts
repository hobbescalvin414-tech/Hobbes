import { z } from "zod";

const id = z.string().min(1).max(500);
const position = z.number().int().positive();
export const bookFields = z.strictObject({
  title: z.string().trim().min(1).max(300),
  author: z.string().trim().max(200),
  category: z.string().trim().min(1).max(100),
  language: z.string().trim().min(1).max(100)
});
const locator = z.strictObject({ id, version: id });
export const bookSchema = bookFields.extend({
  ...locator.shape, revision: position, count: position, words: z.number().int().nonnegative(), fingerprint: id
});
export const passageSchema = z.strictObject({
  book: bookSchema, paragraph: position, text: z.string().min(1).max(2000), fingerprint: id
});
export const citationSchema = passageSchema.extend({
  manuscript:z.strictObject({documentId:id,revision:z.int().nonnegative(),paragraph:position,quote:z.string().min(1).max(400)}).optional(),
  gloss: z.string().max(600).optional()
});
export const librarySearch = z.strictObject({
  query: z.string().trim().max(500), ids: z.array(id).min(1).optional(),
  offset: z.number().int().nonnegative().optional()
});
export const libraryRead = locator.extend({ paragraph: position, length: position.max(8).optional() });
export const libraryAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action:z.literal("chatSemantic"), enabled:z.boolean(), provider:id }),
  z.strictObject({ action:z.literal("semantic"), enabled:z.boolean(), provider:id.optional() }),
  z.strictObject({ action: z.literal("preview"), replace: locator.optional() }),
  z.strictObject({ action: z.literal("confirm"), token: id, fields: bookFields }),
  z.strictObject({ action: z.literal("cancel") }),
  locator.extend({ action: z.literal("remove") }),
  locator.extend({ action: z.literal("index") }),
  librarySearch.extend({ action: z.literal("search"), semantic: z.boolean() }),
  libraryRead.extend({ action: z.literal("read") })
]);
export type LibraryAction = z.infer<typeof libraryAction>;
export type Book = z.infer<typeof bookSchema>;
export function libraryVersions(items: { book: Book }[]) {
  return [...new Map(items.map(({ book }) => [book.id, { source: "library", id: book.id, revision: book.revision }])).values()];
}
export type BookFields = z.infer<typeof bookFields>;
export type Passage = z.infer<typeof passageSchema>;
export type Citation = z.infer<typeof citationSchema>;
export type Preview = { token: string; fields: BookFields; opening: string; words: number };
export type SearchPage = {
  hits: { book: Book; paragraph: number; snippet: string; match: "text" | "semantic" }[];
  next?: number; degraded?: boolean
};
export type Catalogue = { books: Book[]; indexed: string[]; canIndex: boolean; provider?:string; service?:string; enabled?:boolean; chatEnabled?:boolean };
export type LibraryResponse = {
  list: Catalogue; preview: Preview | null; search: SearchPage; read: Passage[];
  chatSemantic: Catalogue; cancel: void; index: void; confirm: Book; remove: void; semantic: Catalogue
};
