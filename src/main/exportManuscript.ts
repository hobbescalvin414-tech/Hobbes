import { randomUUID } from "node:crypto";
import { open, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SaveDialogOptions, SaveDialogReturnValue } from "electron";
import { exportDocx } from "../app/docxExport";
import { exportMarkdown, exportPlainText, prepareManuscriptExport } from "../app/manuscriptExport";
import type { ProjectData } from "../domain/project";
import type { ExportManuscriptInput, ExportResult } from "../shared/export";

type ExportDesktopOptions = {
  defaultDirectory: string;
  protectedDirectories: string[];
  showSaveDialog(options: SaveDialogOptions): Promise<SaveDialogReturnValue>;
  onSaved?(destination: string): void;
};

export async function exportManuscript(project: ProjectData, input: ExportManuscriptInput, desktop: ExportDesktopOptions): Promise<ExportResult> {
  // Capture canonical data before opening the dialog; editing can continue independently.
  const snapshot = prepareManuscriptExport(project, input);
  const extension = { docx: "docx", markdown: "md", text: "txt" }[snapshot.options.format];
  const label = { docx: "Word 文档", markdown: "Markdown", text: "纯文本" }[snapshot.options.format];
  const name = (snapshot.title || snapshot.projectTitle || "稿件").replace(/[\p{Cc}<>:"/\\|?*]/gu, "-").replace(/[. ]+$/u, "").slice(0, 100) || "稿件";
  const scope = snapshot.documents.length === project.documents.length ? "全文" : snapshot.documents.length === 1 ? "章节" : "选定章节";
  const timestamp = new Date().toISOString().replace(/[-:]/gu, "").replace(/T/u, "-").slice(0, 15);
  const selected = await desktop.showSaveDialog({
    title: "导出稿件", defaultPath: join(desktop.defaultDirectory, `${name}-${scope}-${timestamp}.${extension}`),
    filters: [{ name: label, extensions: [extension] }], properties: ["createDirectory", "showOverwriteConfirmation"]
  });
  if (selected.canceled || !selected.filePath) return { status: "cancelled" };
  const destination = resolve(selected.filePath);
  await assertExportDestination(destination, desktop.protectedDirectories);
  const bytes = snapshot.options.format === "docx" ? await exportDocx(snapshot)
    : Buffer.from(snapshot.options.format === "markdown" ? exportMarkdown(snapshot) : exportPlainText(snapshot), "utf8");
  const temporary = join(dirname(destination), `.hobbes-export-${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, destination);
    desktop.onSaved?.(destination);
    return { status: "saved", fileName: basename(destination) };
  } catch {
    throw new Error("无法写入导出文件，请检查保存位置和磁盘空间后重试。正文已保存，不受影响。");
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function assertExportDestination(destination: string, protectedDirectories: string[]): Promise<void> {
  const actualParent = await realpath(dirname(destination));
  const actualDestination = await realpath(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return join(actualParent, basename(destination));
    throw error;
  });
  for (const directory of protectedDirectories) {
    const root = await realpath(directory);
    const path = relative(root, actualDestination);
    const parentPath = relative(root, actualParent);
    const inside = (value: string): boolean => value === "" || (!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value));
    if (inside(path) || inside(parentPath)) throw new Error("请选择应用数据目录以外的位置，避免覆盖正在使用的项目或配置。");
  }
}
