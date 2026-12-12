import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { dialog, type BrowserWindow } from "electron";
import { parseManuscript } from "../app/manuscriptImport";
import { getDocumentText } from "../domain/document";
import { countManuscriptWords } from "../domain/wordCount";
import type { ImportPreview } from "../shared/ipc";

export async function chooseManuscript(window: BrowserWindow) {
  const { canceled, filePaths } = await dialog.showOpenDialog(window, {
    title: "导入作品", properties: ["openFile"],
    filters: [{ name: "Word 或 Markdown", extensions: ["docx", "md", "markdown"] }]
  });
  if (canceled || !filePaths.length) return null;
  const file = filePaths[0];
  const bytes = await readFile(file).catch(() => { throw new Error("无法打开文件，请检查文件是否可读。"); });
  const { single, chapters } = await parseManuscript(basename(file), bytes);
  const text = getDocumentText(single);
  if (!text.trim()) throw new Error("没有找到正文。");
  const preview: ImportPreview = {
    id: randomUUID(), title: basename(file, extname(file)),
    excerpt: text.trim().slice(0, 220), words: countManuscriptWords(text),
    chapters: chapters.map(({ title, content }) => ({ title, words: countManuscriptWords(getDocumentText(content)) }))
  };
  return { preview, chapters, single };
}
