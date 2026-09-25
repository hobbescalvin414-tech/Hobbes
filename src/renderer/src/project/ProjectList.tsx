import { useState } from "react";
import type { ProjectSummary } from "../../../domain/project";

export function ProjectList({ projects, error, onOpen, onCreate, onModelSettings }: {
  projects: ProjectSummary[];
  error: string | null;
  onOpen(id: string): Promise<void>;
  onModelSettings(): void;
  onCreate(template: "single" | "chapters", title: string): Promise<void>;
}): React.JSX.Element {
  const [title, setTitle] = useState("");
  return <main className="project-list"><section><h1>Hobbes</h1><p>选择一个故事，或开始新的写作。</p>
    {projects.map((project) => <button className="project-row" key={project.id} onClick={() => void onOpen(project.id)}><strong>{project.novelTitle || project.projectTitle || "未命名项目"}</strong><span>{project.manuscriptMode === "single" ? "全文" : "分章"} · {project.wordCount} 字 · {new Date(project.updatedAt).toLocaleDateString()}</span></button>)}
    <div className="create-project"><input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="项目标识（可选）" /><button onClick={() => void onCreate("single", title)}>新建全文</button><button onClick={() => void onCreate("chapters", title)}>新建分章</button></div>{error && <p className="error">{error}</p>}
    <button className="project-model-settings" onClick={onModelSettings}>模型与隐私</button>
  </section></main>;
}
