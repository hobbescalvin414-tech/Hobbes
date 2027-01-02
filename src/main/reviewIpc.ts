import { passageSchema } from "../shared/library";
import { windowIpc } from "./windowIpc";
import type { BrowserWindow } from "electron";
import { z } from "zod";
import type { CruiseController } from "../app/cruise";
import type { RuntimeReviewService } from "../app/runtimeReview";
import { StuckActivityProjector } from "../app/stuckActivity";
import { poseForStuckActivity } from "../shared/hobbes";
import { channels } from "../shared/channels";

export const startReviewSchema = z.object({
  projectId: z.string().min(1).max(500),
  requestId: z.string().min(1).max(500),
  sessionId: z.string().min(1).max(500).optional(),
  scope: z.enum(["full", "current", "selected"]),
  documentIds: z.array(z.string().min(1).max(500)).min(1).optional(),
  passages: z.array(passageSchema).max(12).optional(),
  focus: z.string().max(20_000).optional(),
  revision: z.object({
    reportId: z.string().min(1).max(500),
    feedback: z.string().trim().min(1).max(20_000)
  }).strict().optional()
}).strict();
const projectSchema = z.object({ projectId: z.string().min(1).max(500) }).strict();
const saveReportSchema = projectSchema.extend({ sessionId: z.string().min(1).max(500) });
const deleteReportSchema = projectSchema.extend({ id: z.string().min(1).max(500) });
const cancelSchema = z.object({ requestId: z.string().min(1).max(500) }).strict();

export function registerReviewIpc(window: BrowserWindow, review: RuntimeReviewService, cruise: CruiseController): () => Promise<void> {
  const handle = windowIpc(window);
  handle(channels.listReviewReports, (value) => {
    return review.list(projectSchema.parse(value).projectId);
  });
  handle(channels.saveReviewReport, (value) => {
    const input = saveReportSchema.parse(value);
    return review.save(input.projectId, input.sessionId);
  });
  handle(channels.deleteReviewReport, (value) => {
    const input = deleteReportSchema.parse(value);
    return review.remove(input.projectId, input.id);
  });
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  handle(channels.startReview, async (value) => {
    const input = startReviewSchema.parse(value);
    if (active.size) throw new Error("Hobbes 正在审阅，请先结束当前审查。");
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    active.set(input.requestId, { controller, done });
    let admitted = false;
    const projector = new StuckActivityProjector("question", (activity) => {
      if (!window.webContents.isDestroyed()) window.webContents.send(channels.reviewActivity, {
        requestId: input.requestId, label: activity?.label ?? null, pose: activity ? poseForStuckActivity(activity.status) : null
      });
    });
    try {
      await cruise.beginInteractive(input.projectId);
      admitted = true;
      return await review.start(input, controller.signal, (event) => projector.accept(event));
    } finally {
      try {
        projector.finish();
        if (admitted) cruise.endInteractive(input.projectId);
      } finally {
        active.delete(input.requestId);
        finish();
      }
    }
  });
  handle(channels.cancelReview, (value) => {
    active.get(cancelSchema.parse(value).requestId)?.controller.abort();
  });
  return async () => {
    const pending = [...active.values()];
    for (const request of pending) request.controller.abort();
    await Promise.all(pending.map((request) => request.done));
  };
}
