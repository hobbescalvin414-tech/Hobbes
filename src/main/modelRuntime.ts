import { AgentRuntime } from "../runtime/runtime";
import type { ProjectContext, ProviderAdapter, RuntimeComponents, RuntimeHandle, TaskProfile } from "../runtime/types";

/** Captures a provider synchronously, before the Runtime's first microtask. */
export class ModelRuntime {
  constructor(
    private readonly provider: () => ProviderAdapter,
    private readonly components: Omit<RuntimeComponents, "provider">
  ) {}

  capture(): AgentRuntime {
    return new AgentRuntime({ ...this.components, provider: this.provider() });
  }

  start<Input, Result>(task: TaskProfile<Input, Result>, input: Input, project: ProjectContext): RuntimeHandle<Result> {
    return this.capture().start(task, input, project);
  }
}
