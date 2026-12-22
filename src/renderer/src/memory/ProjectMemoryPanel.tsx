import { useState } from "react";
import type { MemoryDirectorySnapshot } from "../../../domain/memoryFiles";
import { isMemoryDirectoryEmpty, MEMORY_INDEX_PATH } from "../../../domain/memoryIndex";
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
  const hasMemory = !isMemoryDirectoryEmpty(memory);

  const clear = async (): Promise<void> => {
    if (!window.confirm("清空本项目的 Memory？")) return;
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
      <Maintenance story={story} target="memory" />
      <div className="memory-list">
        {files.map((file) => (
          <details className="memory-card" key={file.path}>
            <summary>
              <span>{file.name ?? (file.path === MEMORY_INDEX_PATH ? "索引" : file.path.replace(/\.md$/u, ""))}</span>
              <span className="memory-meta">{formatUpdatedAt(file.updatedAt)}</span>
            </summary>
            {file.description && <p className="memory-description">{file.description}</p>}
            <pre>{file.content}</pre>
            {file.reviewNotes?.length ? <details className="memory-sources">
              <summary>判断依据 · {file.reviewNotes.length}</summary>
              {file.reviewNotes.map(note => <div key={note.id}>
                <p>{file.claims?.find(item => item.id === note.id)?.text}</p>
                <span>{note.sources.join("、")}</span>
                {note.reason && <p className="memory-review">待核对 · {note.reason}</p>}
                {file.claims?.find(item => item.id === note.id)?.history?.map((reading, index) => (
                  <details className="memory-history" key={index}>
                    <summary>旧读法 · {formatUpdatedAt(reading.savedAt)}</summary>
                    <p>{reading.text}</p>
                    <span>保留原因 · {reading.reason}</span>
                  </details>
                ))}
              </div>)}
            </details> : null}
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
