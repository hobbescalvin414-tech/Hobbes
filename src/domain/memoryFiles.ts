import type { LegacyProjectMemoryItem } from "./legacyMemory";

export const MEMORY_INDEX_PATH = "MEMORY.md";
export const EMPTY_MEMORY_INDEX = "# Project Memory\n";
export const MEMORY_LIMITS = {
  indexBytes: 32 * 1024,
  topicBytes: 128 * 1024,
  directoryBytes: 2 * 1024 * 1024,
  files: 256
} as const;

export type MemoryMode = "interactive" | "cruising" | "author" | "migration";
export type MemoryChangeKind = "agent" | "clear" | "migration";

export type MemoryFile = {
  path: string;
  content: string;
  name?: string;
  description?: string;
  type?: string;
  byteLength: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type MemoryDirectorySnapshot = {
  generation: number;
  files: MemoryFile[];
};

export type MemoryFileChange =
  | {
      operation: "create";
      path: string;
      content: string;
    }
  | {
      operation: "update";
      path: string;
      expectedRevision: number;
      content: string;
    }
  | {
      operation: "delete";
      path: string;
      expectedRevision: number;
    };

export type CommitMemoryChangesInput = {
  projectId: string;
  invocationId?: string;
  mode: MemoryMode;
  kind?: MemoryChangeKind;
  summary?: string;
  expectedGeneration: number;
  changes: MemoryFileChange[];
};

export type MemoryConflictReason = "content-changed" | "file-created" | "file-deleted" | "directory-changed";

export type MemoryCommitResult =
  | { status: "committed"; generation: number; changedFiles: string[] }
  | {
      status: "conflict";
      generation: number;
      files: Array<{
        path: string;
        expectedRevision?: number;
        currentRevision?: number;
        reason: MemoryConflictReason;
      }>;
    };

export function validateMemoryPath(path: string): void {
  if (path.length > 240) throw new Error("Memory path is too long");
  if (path === MEMORY_INDEX_PATH) return;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(path)) {
    throw new Error("Memory path must be MEMORY.md or a lower-kebab-case Markdown filename");
  }
}

export function memoryByteLength(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

export function isMemoryDirectoryEmpty(directory: Pick<MemoryDirectorySnapshot, "files">): boolean {
  return directory.files.length === 1
    && directory.files[0]?.path === MEMORY_INDEX_PATH
    && directory.files[0].content.trim() === EMPTY_MEMORY_INDEX.trim();
}

export function validateMemoryDirectory(files: readonly Pick<MemoryFile, "path" | "content">[]): void {
  if (files.filter((file) => file.path === MEMORY_INDEX_PATH).length !== 1) {
    throw new Error("Project Memory must contain exactly one MEMORY.md");
  }
  if (files.length > MEMORY_LIMITS.files) throw new Error("Project Memory has too many files");
  let total = 0;
  for (const file of files) {
    const bytes = memoryByteLength(file.content);
    const limit = file.path === MEMORY_INDEX_PATH ? MEMORY_LIMITS.indexBytes : MEMORY_LIMITS.topicBytes;
    if (bytes > limit) throw new Error(`${file.path} exceeds the Memory file size limit`);
    total += bytes;
  }
  if (total > MEMORY_LIMITS.directoryBytes) throw new Error("Project Memory exceeds the directory size limit");
}

export function memoryMetadata(content: string): Pick<MemoryFile, "name" | "description" | "type"> {
  if (!content.startsWith("---\n")) return {};
  const end = content.indexOf("\n---", 4);
  if (end < 0) return {};
  const metadata: Pick<MemoryFile, "name" | "description" | "type"> = {};
  for (const line of content.slice(4, end).split("\n")) {
    const match = /^(name|description|type):\s*(.*?)\s*$/.exec(line);
    if (!match || !match[2]) continue;
    const key = match[1] as "name" | "description" | "type";
    const limit = key === "description" ? 240 : key === "name" ? 120 : 80;
    metadata[key] = unquoteFrontmatterValue(match[2]).slice(0, limit);
  }
  return metadata;
}

function unquoteFrontmatterValue(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (typeof parsed === "string") return parsed;
    } catch {
      return value;
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

export function legacyMemoryDocument(items: readonly LegacyProjectMemoryItem[]): string {
  const active = items
    .filter((item) => item.status === "active")
    .sort((left, right) => left.generation - right.generation || left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  if (active.length === 0) return "";
  const sections = active.map((item) => {
    const metadata = JSON.stringify({
      id: item.id,
      topicKey: item.topicKey,
      kind: item.kind,
      certainty: item.certainty,
      source: item.source,
      sourceQuote: item.sourceQuote,
      sourceSessionId: item.sourceSessionId,
      sourceDocumentId: item.sourceDocumentId,
      sourceRevision: item.sourceRevision,
      lastConfirmedAt: item.lastConfirmedAt,
      generation: item.generation,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt
    }, null, 2);
    return `## ${item.topicKey}\n\n${item.statement}\n\n<details><summary>Imported metadata</summary>\n\n\`\`\`json\n${metadata}\n\`\`\`\n\n</details>`;
  });
  return `# Imported Project Memory\n\nThese active observations were imported from Hobbes' earlier item-based Memory.\n\n${sections.join("\n\n")}\n`;
}

export function legacyMemoryFiles(items: readonly LegacyProjectMemoryItem[]): Array<{ path: string; content: string }> {
  const active = [...items]
    .filter((item) => item.status === "active")
    .sort((left, right) => left.generation - right.generation || left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  const files: Array<{ path: string; content: string }> = [];
  for (let offset = 0; offset < active.length; offset += 20) {
    files.push({
      path: `legacy-memory-${String(files.length + 1).padStart(4, "0")}.md`,
      content: legacyMemoryDocument(active.slice(offset, offset + 20))
    });
  }
  return files;
}

export function legacyMemoryIndex(files: readonly { path: string }[]): string {
  return files.length === 0
    ? EMPTY_MEMORY_INDEX
    : `# Project Memory\n\n${files.map((file) => `- [Imported Memory](${file.path})`).join("\n")}\n`;
}
