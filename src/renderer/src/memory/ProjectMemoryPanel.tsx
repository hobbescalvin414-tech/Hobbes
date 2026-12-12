import { useState } from "react";
import { EMPTY_MEMORY_INDEX, MEMORY_INDEX_PATH, type MemoryDirectorySnapshot } from "../../../domain/memoryFiles";
import { Maintenance } from "../story/StoryPanels";
import type { StorySession } from "../story/useStorySession";

type Props = {
  memory: MemoryDirectorySnapshot;
  story: StorySession;
  onClear(): Promise<void>;
};

export function ProjectMemoryPanel({ memory, story, onClear }: Props): React.JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const files = [...memory.files].sort((left, right) => {
    if (left.path === MEMORY_INDEX_PATH) return -1;
    if (right.path === MEMORY_INDEX_PATH) return 1;
    return left.path.localeCompare(right.path);
  });
  const topics = files.filter((file) => file.path !== MEMORY_INDEX_PATH);
  const index = files.find((file) => file.path === MEMORY_INDEX_PATH);
  const hasMemory = topics.length > 0 || index?.content !== EMPTY_MEMORY_INDEX;

  const clear = async (): Promise<void> => {
    if (!window.confirm("清空 Hobbes 对这个项目的记忆？正文、故事信息和批注不会改变。")) return;
    setError(null);
    setBusy(true);
    try {
      await onClear();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法清空 Memory");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="memory-panel">
      <h3>Memory {topics.length > 0 ? `· ${topics.length}` : ""}</h3>
      <p className="memory-help">Hobbes 对这部作品的理解，会随写作而改变。</p>
      <Maintenance story={story} target="memory" />
      {!hasMemory && <p className="memory-empty">Hobbes 还没有留下主题记忆。</p>}
      <div className="memory-list">
        {files.map((file) => (
          <details className="memory-card" key={file.path}>
            <summary>
              <span>{file.name ?? (file.path === MEMORY_INDEX_PATH ? "索引" : file.path.replace(/\.md$/u, ""))}</span>
              <span className="memory-meta">{formatUpdatedAt(file.updatedAt)}</span>
            </summary>
            {file.description && <p className="memory-description">{file.description}</p>}
            <pre>{file.content}</pre>
          </details>
        ))}
      </div>
      {hasMemory && (
        <button className="secondary clear-memory" disabled={busy || story.active === "memory"} onClick={() => void clear()}>
          {busy ? "正在清空…" : "清空 Memory"}
        </button>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

function formatUpdatedAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}
