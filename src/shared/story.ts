import type { ReaderVersion } from "../domain/reader";

export const graphKinds = ["characters", "plot"] as const;
export type GraphKind = typeof graphKinds[number];

export type StoryGraph = {
  kind: GraphKind;
  source: string;
  links: Record<string, { documentId: string; paragraph: number }[]>;
};

export type ReaderNotes = {
  notes: string;
  readAt: string;
  progress: string;
  changed: boolean;
};

export type ReaderView = ReaderNotes & { versions: ReaderVersion[]; structureRevision: number };

export type StoryData =
  | { section: "tools"; settings: Record<GraphKind, boolean>; hasMissingGraph: boolean }
  | { section: GraphKind; graph: StoryGraph | null }
  | { section: "reader"; reader: ReaderView | null };

export type MaintenanceInput = {
  target: GraphKind | "memory";
  mode: "check" | "rebuild";
  guidance?: string;
};

export type StoryTaskInput = MaintenanceInput | { target: "reader"; mode: "continue" | "restart" };
