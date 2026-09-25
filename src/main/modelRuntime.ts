import { AgentRuntime } from "../runtime/runtime";
import type { ProjectContext, ProviderAdapter, RuntimeComponents, RuntimeHandle, TaskProfile } from "../runtime/types";

/** Captures a provider synchronously, before the Runtime's first microtask. */
export class ModelRuntime {
  constructor(
    private readonly provider: () => ProviderAdapter,
    private readonly components: Omit<RuntimeComponents, "provider">
  ) {}

  start<Input, Result>(task: TaskProfile<Input, Result>, input: Input, project: ProjectContext): RuntimeHandle<Result> {
    const provider = this.provider();
    return new AgentRuntime({ ...this.components, provider }).start(task, input, project);
  }
}
