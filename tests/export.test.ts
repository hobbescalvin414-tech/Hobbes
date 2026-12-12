import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFileSymlink } from "./fileSymlink";
import { ProjectService } from "../src/app/projectService";
import { parseManuscript } from "../src/app/manuscriptImport";
import { exportDocx } from "../src/app/docxExport";
import { exportMarkdown, exportPlainText, prepareManuscriptExport } from "../src/app/manuscriptExport";
import { getDocumentText } from "../src/domain/manuscript";
import { MemoryStore } from "../src/storage/MemoryStore";
import { assertExportDestination, exportManuscript } from "../src/main/exportManuscript";
import { exportManuscriptSchema } from "../src/shared/export";

function projectFixture() {
  const project = new ProjectService(new MemoryStore([])).create("chapters", "Local title");
  project.storyInfo.title = "小说 🌊";
  project.storyInfo.description = "私人故事说明";
  const first = project.documents[0];
  first.title = "第一章";
  first.content.value = { type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: "开头 🌊", marks: [{ type: "bold" }] }, { type: "hardBreak" }, { type: "text", text: "换行" }] },
    { type: "paragraph" },
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "正文小标题" }] },
    { type: "blockquote", content: [{ type: "paragraph", content: [{ type: "text", text: "引文" }] }] },
    { type: "orderedList", attrs: { start: 3 }, content: [
      { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "列表甲" }] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "嵌套项" }] }] }] }] },
      { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "列表乙" }] }] }
    ] },
    { type: "codeBlock", content: [{ type: "text", text: "```代码\n第二行" }] },
    { type: "paragraph", content: [{ type: "text", text: "网页", marks: [{ type: "link", attrs: { href: "https://example.org" } }, { type: "italic" }, { type: "underline" }, { type: "strike" }] }] }
  ] };
  const second = { ...structuredClone(first), id: "empty-chapter", title: "第二章（空）", order: first.order + 1, content: { schemaVersion: 1 as const, value: { type: "doc", content: [{ type: "paragraph" }] } } };
  project.documents = [second, first];
  project.annotations = [{ id: "annotation", projectId: project.project.id, documentId: first.id, kind: "author-note", text: "私人批注", createdAt: "2026-09-13", anchor: { documentId: first.id, revision: first.revision, from: 1, to: 3, quote: "开头" } }];
  return project;
}

describe("canonical manuscript export", () => {
  it("orders active canonical chapters and excludes metadata and annotations by default", () => {
    const project = projectFixture();
    const before = structuredClone(project);
    const snapshot = prepareManuscriptExport(project, { projectId: project.project.id, format: "text" });
    expect(snapshot.documents.map((document) => document.title)).toEqual(["第一章", "第二章（空）"]);
    expect(exportPlainText(snapshot)).toBe(`第一章\n\n${getDocumentText(project.documents[1].content)}\n\n第二章（空）\n\n\n`);
    expect(exportPlainText(snapshot)).not.toContain("私人");
    expect(exportPlainText(snapshot)).not.toContain("小说 🌊");
    expect(project).toEqual(before);
    project.documents[1].title = "编辑中的新标题";
    expect(exportPlainText(snapshot)).not.toContain("编辑中的新标题");
  });

  it("exports selected chapters in manuscript order and adds only explicitly selected extras", () => {
    const project = projectFixture();
    const snapshot = prepareManuscriptExport(project, { projectId: project.project.id, format: "text", documentIds: [project.documents[1].id], includeTitle: true, includeStoryInfo: true, includeAnnotations: true });
    const text = exportPlainText(snapshot);
    expect(text).toContain("小说 🌊");
    expect(text).toContain("私人故事说明");
    expect(text).toContain("作者批注\n\n第一章\n原文：开头\n批注：私人批注");
    expect(text).not.toContain("第二章");
  });

  it("does not invent a chapter heading for single manuscripts", () => {
    const project = projectFixture();
    project.project.manuscriptMode = "single";
    project.documents = [project.documents[1]];
    expect(exportPlainText(prepareManuscriptExport(project, { projectId: project.project.id, format: "text" }))).toBe(`${getDocumentText(project.documents[0].content)}\n`);
  });

  it("maps Markdown lists, quotes, code fences, marks, hard breaks and empty chapters", () => {
    const project = projectFixture();
    const markdown = exportMarkdown(prepareManuscriptExport(project, { projectId: project.project.id, format: "markdown" }));
    expect(markdown).toContain("**开头 🌊**  \n换行");
    expect(markdown).toContain("## 正文小标题");
    expect(markdown).toContain("> 引文");
    expect(markdown).toContain("3. 列表甲\n   \n   - 嵌套项\n4. 列表乙");
    expect(markdown).toContain("````\n```代码\n第二行\n````");
    expect(markdown).toContain("<https://example.org>");
    expect(markdown).toContain("# 第二章（空）");
  });

  it("keeps a centered paragraph and struck text across a Word round trip", async () => {
    const project = new ProjectService(new MemoryStore([])).create("single");
    project.documents[0].content.value = { type: "doc", content: [
      { type: "paragraph", attrs: { textAlign: "center" }, content: [
        { type: "text", text: "原句", marks: [{ type: "strike" }] },
        { type: "text", text: "新句" }
      ] }
    ] };
    const bytes = await exportDocx(prepareManuscriptExport(project, { projectId: project.project.id, format: "docx" }));
    const imported = await parseManuscript("样稿.docx", bytes);
    expect(imported.single.value).toEqual(project.documents[0].content.value);
  });

  it("creates a valid DOCX package preserving manuscript text, numbering and formatting", async () => {
    const project = projectFixture();
    const zip = await JSZip.loadAsync(await exportDocx(prepareManuscriptExport(project, { projectId: project.project.id, format: "docx" })));
    const xml = await zip.file("word/document.xml")!.async("string");
    for (const text of ["第一章", "第二章（空）", "开头 🌊", "换行", "正文小标题", "引文", "列表甲", "嵌套项", "列表乙", "```代码", "第二行", "网页"]) expect(xml).toContain(text);
    expect(xml).toContain("<w:b/>");
    expect(xml).toContain("<w:br/>");
    expect(xml).toContain("<w:numPr>");
    expect(xml).toContain("<w:hyperlink");
    expect(xml).not.toContain("私人");
    const numbering = await zip.file("word/numbering.xml")!.async("string");
    expect(numbering).toContain('w:start w:val="3"');
    expect(numbering).toContain('w:left="1440"');
  });

  it("rejects missing or foreign chapters, duplicate ids and unsupported content without changing the project", () => {
    const project = projectFixture();
    expect(() => prepareManuscriptExport(project, { projectId: "other-project", format: "text" })).toThrow("项目不匹配");
    expect(() => prepareManuscriptExport(project, { projectId: project.project.id, format: "text", documentIds: ["trashed-or-unknown"] })).toThrow("活动正文");
    expect(exportManuscriptSchema.safeParse({ projectId: project.project.id, format: "text", documentIds: ["x", "x"] }).success).toBe(false);
    project.documents[0].content.value = { type: "doc", content: [{ type: "image", attrs: { src: "unknown" } }] };
    const before = structuredClone(project);
    expect(() => prepareManuscriptExport(project, { projectId: project.project.id, format: "docx" })).toThrow("暂不支持");
    expect(project).toEqual(before);
  });
});

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });
async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "hobbes-export-test-"));
  directories.push(directory);
  return directory;
}

describe("desktop export publication", () => {
  it("cancels without creating files and asks the native dialog for overwrite confirmation", async () => {
    const project = projectFixture();
    const directory = await temporaryDirectory();
    const dialog = vi.fn(async () => ({ canceled: true, filePath: "" }));
    expect(await exportManuscript(project, { projectId: project.project.id, format: "text" }, { defaultDirectory: directory, protectedDirectories: [], showSaveDialog: dialog })).toEqual({ status: "cancelled" });
    expect(dialog).toHaveBeenCalledWith(expect.objectContaining({ properties: expect.arrayContaining(["showOverwriteConfirmation"]), defaultPath: expect.stringMatching(/\.txt$/u) }));
    expect(await readdir(directory)).toEqual([]);
  });

  it("publishes complete output after native acceptance and retains the pre-dialog snapshot", async () => {
    const project = projectFixture();
    const directory = await temporaryDirectory();
    const path = join(directory, "manuscript.md");
    await writeFile(path, "Old export");
    const result = await exportManuscript(project, { projectId: project.project.id, format: "markdown" }, { defaultDirectory: directory, protectedDirectories: [], showSaveDialog: async () => {
      project.documents[1].title = "Later title";
      return { canceled: false, filePath: path };
    } });
    expect(result).toEqual({ status: "saved", fileName: "manuscript.md" });
    expect(await readFile(path, "utf8")).toContain("第一章");
    expect(await readFile(path, "utf8")).not.toContain("Later title");
    expect(await readdir(directory)).toEqual(["manuscript.md"]);
  });

  it("refuses the live data directory and its directory alias", async () => {
    const directory = await temporaryDirectory();
    const live = join(directory, "live");
    await mkdir(live);
    await writeFile(join(live, "hobbes.sqlite"), "Keep this database");
    await symlink(live, join(directory, "alias"), process.platform === "win32" ? "junction" : "dir");
    await expect(assertExportDestination(join(live, "config.json"), [live])).rejects.toThrow("应用数据目录");
    await expect(assertExportDestination(join(directory, "alias", "hobbes.sqlite"), [live])).rejects.toThrow("应用数据目录");
  });

  it("refuses a file symlink into the live data directory", async (context) => {
    const directory = await temporaryDirectory();
    const live = join(directory, "live");
    await mkdir(live);
    await writeFile(join(live, "hobbes.sqlite"), "Keep this database");
    await createFileSymlink(context, join(live, "hobbes.sqlite"), join(directory, "outside.txt"));
    await expect(assertExportDestination(join(directory, "outside.txt"), [live])).rejects.toThrow("应用数据目录");
    expect(await readFile(join(live, "hobbes.sqlite"), "utf8")).toBe("Keep this database");
  });

  it("cleans temporary output after publication failure and leaves source content intact", async () => {
    const project = projectFixture();
    const before = structuredClone(project);
    const directory = await temporaryDirectory();
    const destination = join(directory, "occupied");
    await mkdir(destination);
    await writeFile(join(destination, "keep"), "untouched");
    await expect(exportManuscript(project, { projectId: project.project.id, format: "text" }, { defaultDirectory: directory, protectedDirectories: [], showSaveDialog: async () => ({ canceled: false, filePath: destination }) })).rejects.toThrow("无法写入");
    expect(await readdir(directory)).toEqual(["occupied"]);
    expect(await readFile(join(destination, "keep"), "utf8")).toBe("untouched");
    expect(project).toEqual(before);
  });
});
