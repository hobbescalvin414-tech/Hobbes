import { useState } from "react";
import type { ProjectMemorySnapshot } from "../../../domain/memory";

type Props = {
  projectId: string;
  memory: ProjectMemorySnapshot;
  onChange(memory: ProjectMemorySnapshot): void;
};

export function ProjectMemoryPanel({ projectId, memory, onChange }: Props): React.JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const run = async (operation: () => Promise<ProjectMemorySnapshot>): Promise<void> => {
    setError(null);
    try {
      onChange(await operation());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法更新项目理解");
    }
  };

  return (
    <details className="memory-panel">
      <summary>项目理解 {memory.items.length > 0 ? `· ${memory.items.length}` : ""}</summary>
      <p className="memory-help">这是 Hobbes 可修正的工作假设，不会覆盖正文或作者批注。</p>
      {memory.items.length === 0 ? <p className="memory-empty">还没有保存的项目理解。</p> : (
        <ul className="memory-list">
          {memory.items.map((item) => (
            <li key={item.id}>
              <span className="memory-meta">{item.kind} · {item.certainty} · {item.source} · {item.lastConfirmedAt ?? "未确认"}</span>
              <p>{item.statement}</p>
              {item.sourceQuote && <p className="memory-source">来源：“{item.sourceQuote}”</p>}
              <div className="memory-actions">
                <button className="secondary" onClick={() => {
                  const statement = window.prompt("修正这条理解", item.statement)?.trim();
                  if (statement) void run(() => window.hobbes.correctMemory({
                    projectId, id: item.id, statement, expectedGeneration: memory.generation
                  }));
                }}>修正</button>
                <button className="secondary" onClick={() => void run(() => window.hobbes.forgetMemory({
                  projectId, id: item.id, expectedGeneration: memory.generation
                }))}>忘记</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {memory.items.length > 0 && (
        <button className="secondary clear-memory" onClick={() => void run(() => window.hobbes.clearMemory({
          projectId, expectedGeneration: memory.generation
        }))}>清空项目理解</button>
      )}
      {error && <p className="error">{error}</p>}
    </details>
  );
}
