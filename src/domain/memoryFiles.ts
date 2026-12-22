import type { LegacyProjectMemoryItem } from "./legacyMemory";
import { DomainError } from "../shared/domainError";
import { updateClaims, validateClaimLinks, type MemoryClaim } from "./memoryClaims";
import { EMPTY_MEMORY_INDEX, MEMORY_INDEX_PATH } from "./memoryIndex";

export { EMPTY_MEMORY_INDEX, MEMORY_INDEX_PATH, isMemoryDirectoryEmpty } from "./memoryIndex";
export const MEMORY_LIMITS = {
  indexBytes: 32 * 1024,
  topicBytes: 128 * 1024,
  directoryBytes: 2 * 1024 * 1024,
  files: 256
} as const;

export type MemoryMode = "interactive" | "cruising" | "author" | "migration";
export type MemoryChangeKind = "agent" | "clear" | "migration";

export type MemoryFile = {
  claims?: MemoryClaim[];
  /** Computed for the read-only panel, never persisted. */
  reviewNotes?: { id: string; sources: string[]; reason?: string }[];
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
      claims?: MemoryClaim[];
      path: string;
      content: string;
    }
  | {
      operation: "update";
      claims?: MemoryClaim[];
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
  if (path.length > 240) throw new DomainError("memory-path-invalid", "Memory 路径过长；请使用不超过 240 字符的文件名。");
  if (path === MEMORY_INDEX_PATH) return;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(path)) {
    throw new DomainError("memory-path-invalid", "Memory 路径必须是 MEMORY.md，或使用小写 kebab-case 的 Markdown 文件名，例如 plot.md。");
  }
}

export function memoryByteLength(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

export function validateMemoryDirectory(files: readonly Pick<MemoryFile, "path" | "content" | "claims">[]): void {
  if (files.filter((file) => file.path === MEMORY_INDEX_PATH).length !== 1) {
    throw new DomainError("memory-index-required", "项目 Memory 必须且只能包含一个 MEMORY.md；请保留这个索引文件。");
  }
  if (files.length > MEMORY_LIMITS.files) throw new DomainError("memory-directory-full", "项目 Memory 文件过多；请合并相关主题后重试。");
  let total = 0;
  for (const file of files) {
    if (file.claims?.length) {
      if (file.path === MEMORY_INDEX_PATH) throw new DomainError("memory-index-claim", "请把判断写在主题文件中。");
      updateClaims(file.content, [], file.claims);
      total += memoryByteLength(JSON.stringify(file.claims));
    }
    const bytes = memoryByteLength(file.content);
    const limit = file.path === MEMORY_INDEX_PATH ? MEMORY_LIMITS.indexBytes : MEMORY_LIMITS.topicBytes;
    if (bytes > limit) throw new DomainError("memory-file-too-large", `${file.path} 超过 Memory 文件大小限制；请精简内容或拆分主题后重试。`);
    total += bytes;
  }
  if (total > MEMORY_LIMITS.directoryBytes) throw new DomainError("memory-directory-full", "项目 Memory 超过目录大小限制；请精简重复或陈旧记忆后重试。");
  validateClaimLinks(files);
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
    return `## ${item.topicKey}\n\n${item.statement}\n\n<details><summary>导入的元数据</summary>\n\n\`\`\`json\n${metadata}\n\`\`\`\n\n</details>`;
  });
  return `# 导入的项目 Memory\n\n以下有效观察从 Hobbes 早期基于条目的 Memory 中导入。\n\n${sections.join("\n\n")}\n`;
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
    : `# 项目 Memory\n\n${files.map((file) => `- [导入的 Memory](${file.path})`).join("\n")}\n`;
}
