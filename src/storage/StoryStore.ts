import type { DatabaseSync } from "node:sqlite";
import type { ReaderState } from "../domain/reader";
import type { GraphKind, StoryGraph } from "../shared/story";

export interface StoryStore {
  getGraph(projectId: string, kind: GraphKind): StoryGraph | null;
  saveGraphs(projectId: string, graphs: StoryGraph[]): void;
  getGraphSettings(projectId: string): Record<GraphKind, boolean>;
  setGraphMaintenance(projectId: string, kind: GraphKind, enabled: boolean): void;
  getReader(projectId: string): ReaderState | null;
  saveReader(projectId: string, state: ReaderState): void;
}

export class SqliteStoryStore implements StoryStore {
  constructor(private readonly db: DatabaseSync) {}

  getGraph(projectId: string, kind: GraphKind): StoryGraph | null {
    const row = this.db.prepare("SELECT graph_json FROM story_graphs WHERE project_id = ? AND kind = ?").get(projectId, kind);
    return row?.graph_json ? JSON.parse(String(row.graph_json)) : null;
  }

  saveGraphs(projectId: string, graphs: StoryGraph[]): void {
    const save = this.db.prepare(`
      INSERT INTO story_graphs (project_id, kind, graph_json) VALUES (?, ?, ?)
      ON CONFLICT (project_id, kind) DO UPDATE SET graph_json = excluded.graph_json
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const graph of graphs) save.run(projectId, graph.kind, JSON.stringify(graph));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getGraphSummary(projectId: string) {
    const settings = { characters: false, plot: false };
    const rows = this.db.prepare("SELECT kind, enabled, graph_json IS NOT NULL AS present FROM story_graphs WHERE project_id = ?").all(projectId);
    for (const row of rows) {
      settings[row.kind as GraphKind] = Boolean(row.enabled);
    }
    return { settings, hasMissingGraph: rows.filter(row => row.present).length < 2 };
  }

  getGraphSettings(projectId: string): Record<GraphKind, boolean> {
    return this.getGraphSummary(projectId).settings;
  }

  setGraphMaintenance(projectId: string, kind: GraphKind, enabled: boolean): void {
    this.db.prepare(`
      INSERT INTO story_graphs (project_id, kind, enabled) VALUES (?, ?, ?)
      ON CONFLICT (project_id, kind) DO UPDATE SET enabled = excluded.enabled
    `).run(projectId, kind, Number(enabled));
  }

  getReader(projectId: string): ReaderState | null {
    const row = this.db.prepare("SELECT state_json FROM reader_state WHERE project_id = ?").get(projectId);
    return row ? JSON.parse(String(row.state_json)) : null;
  }

  saveReader(projectId: string, state: ReaderState): void {
    this.db.prepare(`
      INSERT INTO reader_state (project_id, state_json) VALUES (?, ?)
      ON CONFLICT (project_id) DO UPDATE SET state_json = excluded.state_json
    `).run(projectId, JSON.stringify(state));
  }
}
