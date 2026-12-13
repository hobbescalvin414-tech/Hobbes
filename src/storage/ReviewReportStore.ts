import { reviewReportSchema, type ReviewReport } from "../domain/reviewReport";

export interface ReviewReportStore {
  listReviewReports(projectId: string): ReviewReport[];
  getReviewReport(projectId: string, id: string): ReviewReport | null;
  saveReviewReport(report: ReviewReport): ReviewReport;
  deleteReviewReport(projectId: string, id: string): boolean;
}

export class MemoryReviewReportStore implements ReviewReportStore {
  private readonly reports = new Map<string, ReviewReport>();

  constructor(private readonly assertProject: (id: string) => void) {}

  deleteProject(projectId: string) {
    for (const [key, report] of this.reports) if (report.projectId === projectId) this.reports.delete(key);
  }

  listReviewReports(projectId: string): ReviewReport[] {
    this.assertProject(projectId);
    return [...this.reports.values()].filter((report) => report.projectId === projectId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
      .map((report) => structuredClone(report));
  }

  getReviewReport(projectId: string, id: string): ReviewReport | null {
    this.assertProject(projectId);
    const report = this.reports.get(JSON.stringify([projectId, id]));
    return report ? structuredClone(report) : null;
  }

  saveReviewReport(input: ReviewReport): ReviewReport {
    const report = reviewReportSchema.parse(input);
    this.assertProject(report.projectId);
    const existing = this.getReviewReport(report.projectId, report.id);
    if (existing) return assertSameReport(existing, report);
    if (report.provenance?.invocationId && [...this.reports.values()].some((item) => item.provenance?.invocationId === report.provenance?.invocationId)) {
      throw new Error("Review invocation already saved");
    }
    this.reports.set(JSON.stringify([report.projectId, report.id]), structuredClone(report));
    return structuredClone(report);
  }

  deleteReviewReport(projectId: string, id: string): boolean {
    this.assertProject(projectId);
    return this.reports.delete(JSON.stringify([projectId, id]));
  }
}

export function assertSameReport(existing: ReviewReport, candidate: ReviewReport): ReviewReport {
  if (JSON.stringify(reviewReportSchema.parse(existing)) !== JSON.stringify(reviewReportSchema.parse(candidate))) throw new Error("Review report ID collision");
  return structuredClone(existing);
}
