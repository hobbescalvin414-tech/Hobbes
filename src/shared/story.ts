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

export type StoryData = {
  graphs: Partial<Record<GraphKind, StoryGraph>>;
  settings: Record<GraphKind, boolean>;
  reader: ReaderNotes | null;
};

export type MaintenanceInput = {
  target: GraphKind | "memory";
  mode: "check" | "rebuild";
  guidance?: string;
};

export type StoryTaskInput = MaintenanceInput | { target: "reader"; mode: "continue" | "restart" };
