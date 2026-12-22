export const MEMORY_INDEX_PATH = "MEMORY.md";
export const EMPTY_MEMORY_INDEX = "# 项目 Memory\n";
const LEGACY_EMPTY_MEMORY_INDEX = "# Project Memory\n";

export function isMemoryDirectoryEmpty(directory: { files: readonly { path: string; content: string }[] }): boolean {
  return directory.files.length === 1
    && directory.files[0]?.path === MEMORY_INDEX_PATH
    && [EMPTY_MEMORY_INDEX.trim(), LEGACY_EMPTY_MEMORY_INDEX.trim()].includes(directory.files[0].content.trim());
}
