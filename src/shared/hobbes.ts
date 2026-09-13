import type { StuckActivity } from "./stuck";

export type HobbesPose = "writing" | "reading" | "thinking" | "sleeping";

export function poseForStuckActivity(status: StuckActivity["status"]): HobbesPose {
  switch (status) {
    case "maintaining-memory":
    case "preparing-result": return "writing";
    case "reading-selection":
    case "reading-chapter":
    case "reading-manuscript":
    case "searching-manuscript":
    case "reading-annotations":
    case "reading-memory": return "reading";
    default: return "thinking";
  }
}
