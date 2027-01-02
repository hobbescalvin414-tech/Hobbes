import type { AuthorProfiles } from "../app/authorProfiles";
import { AgentRuntime } from "../runtime/runtime";
import type { ProjectContext, ProviderAdapter, RuntimeComponents, RuntimeHandle, TaskProfile } from "../runtime/types";

/** Captures a provider synchronously, before the Runtime's first microtask. */
export class ModelRuntime {
  constructor(
    private readonly provider: () => ProviderAdapter,
    private readonly components: Omit<RuntimeComponents, "provider">,
    private readonly profiles?: AuthorProfiles
  ) {}

  capture(): AgentRuntime {
    return new AgentRuntime({ ...this.components, provider: this.provider() });
  }

  start<Input, Result>(task: TaskProfile<Input, Result>, input: Input, project: ProjectContext): RuntimeHandle<Result> {
    return this.capture().start(this.profiles?.attach(task, project.projectId) ?? task, input, project);
  }
}
