import type { DatabaseSync } from "node:sqlite";
import { reviewReportSchema, type ReviewReport } from "../domain/reviewReport";
import { assertSameReport, type ReviewReportStore } from "./ReviewReportStore";

type ReportRow = { id: string; project_id: string; title: string; content: string; created_at: string; source_json: string; provenance_json: string | null };

export class SqliteReviewReportStore implements ReviewReportStore {
  constructor(private readonly database: DatabaseSync) {}

  listReviewReports(projectId: string): ReviewReport[] {
    this.assertProject(projectId);
    return (this.database.prepare("SELECT * FROM review_reports WHERE project_id = ? ORDER BY created_at DESC, id DESC").all(projectId) as unknown as ReportRow[]).map(fromRow);
  }

  getReviewReport(projectId: string, id: string): ReviewReport | null {
    this.assertProject(projectId);
    const row = this.database.prepare("SELECT * FROM review_reports WHERE project_id = ? AND id = ?").get(projectId, id) as ReportRow | undefined;
    return row ? fromRow(row) : null;
  }

  saveReviewReport(input: ReviewReport): ReviewReport {
    const report = reviewReportSchema.parse(input);
    this.assertProject(report.projectId);
    const existing = this.getReviewReport(report.projectId, report.id);
    if (existing) return assertSameReport(existing, report);
    this.database.prepare(`INSERT INTO review_reports
      (id, project_id, title, content, created_at, source_json, provenance_json, invocation_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(report.id, report.projectId, report.title, report.content, report.createdAt,
        JSON.stringify(report.source), report.provenance ? JSON.stringify(report.provenance) : null, report.provenance?.invocationId ?? null);
    return structuredClone(report);
  }

  deleteReviewReport(projectId: string, id: string): boolean {
    this.assertProject(projectId);
    return this.database.prepare("DELETE FROM review_reports WHERE project_id = ? AND id = ?").run(projectId, id).changes > 0;
  }

  private assertProject(projectId: string): void {
    if (!this.database.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) throw new Error("Project not found");
  }
}

function fromRow(row: ReportRow): ReviewReport {
  return reviewReportSchema.parse({ id: row.id, projectId: row.project_id, title: row.title, content: row.content,
    createdAt: row.created_at, source: JSON.parse(row.source_json), ...(row.provenance_json ? { provenance: JSON.parse(row.provenance_json) } : {}) });
}
