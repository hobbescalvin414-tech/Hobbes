export type CruiseMode = "off" | "quiet";

export type CruiseStatus =
  | "disabled"
  | "idle"
  | "waiting"
  | "running"
  | "preempting"
  | "succeeded"
  | "no-change"
  | "cancelled"
  | "failed"
  | "deferred";

export type CruiseSettings = {
  projectId: string;
  mode: CruiseMode;
  intervalMinutes: number;
  confirmedAt?: string;
  updatedAt: string;
};

export type CruiseDisclosure = {
  configurationRevision?: number;
  model: string;
  baseURL: string;
};

export type CruiseState = {
  projectId: string;
  lastStatus: CruiseStatus;
  lastStartedAt?: string;
  lastCompletedAt?: string;
  nextEligibleAt?: string;
  sessionRunCount: number;
};

export type CruiseBaseline = {
  chapters: { id: string; title: string; revision: number; paragraphs: string[] }[];
  story: { title: string; description: string };
  annotations: { id: string; documentId: string; text: string; quote: string; kind: string }[];
};

export type CruiseTaskState = {
  projectId: string;
  taskId: string;
  taskVersion: number;
  lastSourceFingerprint?: string;
  baseline?: CruiseBaseline;
  lastStatus: CruiseStatus;
  lastStartedAt?: string;
  lastCompletedAt?: string;
};

export type CruiseStatusView = CruiseState & {
  mode: CruiseMode;
  activity: "sleeping" | "reading" | "remembering" | "maintaining-memory" | "thinking" | "preempting" | "resuming";
  label: string;
};
