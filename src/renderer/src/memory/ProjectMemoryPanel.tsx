import { useState } from "react";
import type { MemoryDirectorySnapshot } from "../../../domain/memoryFiles";
import { isMemoryDirectoryEmpty, MEMORY_INDEX_PATH } from "../../../domain/memoryIndex";
import { Maintenance } from "../story/StoryPanels";
import type { StorySession } from "../story/useStorySession";

type Props = {
  projectId?: string;
  memory: MemoryDirectorySnapshot;
  story: StorySession;
  onClear(): Promise<void>;
};

export function ProjectMemoryPanel({ projectId, memory, story, onClear }: Props): React.JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [correction,setCorrection] = useState("");
  const [notice,setNotice] = useState("");
  const changeProfile = async (clear: boolean) => {
    if (!projectId || !window.hobbes.authorProfile || (clear && !window.confirm("清空本书作者画像？创作记录和作品记忆会保留。"))) return;
    setBusy(true);
    try {
      await window.hobbes.authorProfile(clear ? { projectId, action: "clear" } : { projectId, action: "correct", text: correction });
      setCorrection("");
      setNotice(clear ? "本书画像已清空" : "已纠正，下次交流生效");
    } catch { setNotice("未能更新本书画像，请重试"); }
    finally { setBusy(false); }
  };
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
              {file.reviewNotes.map((note, i) => <div key={i}>
                <p>{note.text}</p>
                <span>{note.sources.join("、")}</span>
                {note.reason && <p className="memory-review">待核对 · {note.reason}</p>}
                {file.claims?.[i]?.history?.map((reading, index) => (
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
      {projectId && <details className="memory-card">
        <summary>纠正本书作者画像</summary>
        <p>只影响这本书的评稿和提问，作品记忆会保留。</p>
        <textarea aria-label="本书画像纠正" maxLength={400} value={correction} placeholder="例如，省略解释只适用于开篇"
          onChange={e => { setCorrection(e.target.value); setNotice(""); }} />
        <button className="secondary" disabled={busy || !correction.trim()} onClick={() => void changeProfile(false)}>保存纠正</button>
        <button className="secondary" disabled={busy} onClick={() => void changeProfile(true)}>清空本书画像</button>
        <p role="status">{notice}</p>
      </details>}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

function formatUpdatedAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}
