import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewPanel } from "../src/renderer/src/review/ReviewPanel";
import type { ReviewSessionController } from "../src/renderer/src/review/useReviewSession";

function session(): ReviewSessionController {
  return {
    passages: [], setPassages() {}, result: null, scope: "full", focus: "", feedback: "", selectedIds: [], busy: false, error: null, activity: null, pose: null,
    canStart: true, sourceChanged: false, historyLoading: false, historyError: null, saving: false,
    reports: [{
      id: "report", projectId: "project", title: "车铃为何没有带来行动", content: "迟疑的后果还没有落到人物身上。",
      createdAt: "2026-09-13T00:00:00Z", source: { capturedAt: "2026-09-13T00:00:00Z", scope: "full" }
    }],
    setScope() {}, setFocus() {}, setFeedback() {}, selectReport() {}, toggleDocument() {}, cancel() {}, discard() {},
    async start() {}, async reloadHistory() {}, async saveResult() {}, async removeReport() {},
    sourceHasChanges: () => false
  };
}

describe("review history panel", () => {
  it("keeps an ended report in a collapsed titled history entry", () => {
    const html = renderToStaticMarkup(createElement(ReviewPanel, { session: session(), documents: [], manuscriptMode: "single" }));
    expect(html).toContain('<details class="review-report">');
    expect(html).toContain("车铃为何没有带来行动");
    expect(html).toContain("迟疑的后果还没有落到人物身上。");
    expect(html).not.toContain(">结束</button>");
  });

  it("opens the new saved report and offers end without removing its history", () => {
    const current = session();
    const report = current.reports[0];
    current.result = { sessionId: report.id, title: report.title, content: report.content, createdAt: report.createdAt, source: report.source, saved: true };
    const html = renderToStaticMarkup(createElement(ReviewPanel, { session: current, documents: [], manuscriptMode: "single" }));
    expect(html).toContain('<details class="review-report" open="">');
    expect(html).toContain(">结束</button>");
    expect(html).toContain("历史报告");
    expect(html).toContain("修订报告");
    expect(html).toContain('id="review-feedback"');
    expect(html).not.toContain('id="review-scope"');
    expect(html).not.toContain('id="review-focus"');
    expect(html).not.toContain("重新审一遍");
  });
});
