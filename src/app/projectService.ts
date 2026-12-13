import type { ManuscriptMode, NewProject, OpenedProject, ProjectData, ProjectSummary } from "../domain/project";
import type { Store } from "../storage/Store";

export class ProjectService {
  constructor(private readonly store: Store) {}

  list(): ProjectSummary[] {
    return this.store.listProjects();
  }

  trashed() {
    return this.store.listTrashedProjects();
  }

  rename(projectId: string, title: string) {
    this.store.renameProject(projectId, title.trim());
  }

  trash(projectId: string) {
    this.store.trashProject(projectId);
  }

  restore(projectId: string) {
    this.store.restoreProject(projectId);
  }

  delete(projectId: string) {
    this.store.deleteProject(projectId);
  }

  writingActivity() {
    return this.store.writingActivity().map(({ day, score }) => ({
      day, level: score >= 1500 ? 4 : score >= 500 ? 3 : score >= 100 ? 2 : 1
    }));
  }

  lastOpened(): string | null {
    return this.store.getLastOpenedProjectId();
  }

  create(template: ManuscriptMode, projectTitle?: string, documents?: NewProject["documents"]): ProjectData {
    const title = projectTitle?.trim() || "未命名项目";
    const project = this.store.createProject({ template, projectTitle: title, documents });
    this.store.setLastOpenedProjectId(project.project.id);
    return project;
  }

  open(projectId?: string): OpenedProject {
    const resolved = projectId ?? this.store.getLastOpenedProjectId() ?? this.store.listProjects()[0]?.id;
    if (!resolved) throw new Error("Project not found");
    const project = this.store.getProject(resolved);
    const recoveryDocumentIds = this.store.recoveryDocumentIds(resolved);
    this.store.setLastOpenedProjectId(resolved);
    return { ...project, recoveryDocumentIds };
  }
}
