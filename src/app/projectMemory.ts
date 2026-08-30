import type { ProjectMemoryItem, ProjectMemorySnapshot } from "../domain/memory";
import type { Store } from "../storage/Store";

export type MemoryDigest = {
  generation: number;
  note: string;
  items: Array<Pick<ProjectMemoryItem, "topicKey" | "kind" | "statement" | "certainty">>;
};

export function buildMemoryDigest(
  snapshot: ProjectMemorySnapshot,
  limits: { maxItems: number; maxCharacters: number } = { maxItems: 5, maxCharacters: 1_200 }
): MemoryDigest {
  const items: MemoryDigest["items"] = [];
  let used = 0;
  const ordered = [...snapshot.items].sort((left, right) =>
    left.topicKey.localeCompare(right.topicKey) || left.id.localeCompare(right.id)
  );
  for (const item of ordered) {
    if (items.length >= limits.maxItems) break;
    const remaining = limits.maxCharacters - used;
    if (remaining <= 0) break;
    const statement = item.statement.slice(0, remaining);
    items.push({ topicKey: item.topicKey, kind: item.kind, statement, certainty: item.certainty });
    used += statement.length;
  }
  return {
    generation: snapshot.generation,
    note: "Older, revisable working hypotheses. Current author statements, manuscript, and author annotations take priority.",
    items
  };
}

export class ProjectMemoryService {
  constructor(private readonly store: Store) {}

  correct(projectId: string, id: string, statement: string, expectedGeneration: number): ProjectMemorySnapshot {
    return this.store.correctProjectMemory(projectId, id, statement.trim(), expectedGeneration);
  }

  forget(projectId: string, id: string, expectedGeneration: number): ProjectMemorySnapshot {
    return this.store.forgetProjectMemory(projectId, id, expectedGeneration);
  }

  clear(projectId: string, expectedGeneration: number): ProjectMemorySnapshot {
    return this.store.clearProjectMemory(projectId, expectedGeneration);
  }

  undo(projectId: string, id: string): ProjectMemorySnapshot {
    return this.store.undoProjectMemory(projectId, id);
  }
}
