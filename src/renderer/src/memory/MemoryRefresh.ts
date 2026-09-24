import type { CruiseStatusView } from "../../../domain/cruise";
import type { MemoryDirectorySnapshot } from "../../../domain/memoryFiles";

/** One opened project's Memory reads; never replaces manuscript editing state. */
export class MemoryRefresh {
  private active = true;
  private request = 0;
  private clearing: Promise<void> | null = null;
  private lastCruiseCompletion: string | undefined;

  constructor(
    readonly projectId: string,
    private readonly load: () => Promise<MemoryDirectorySnapshot>,
    private readonly clearSnapshot: (memory: MemoryDirectorySnapshot) => Promise<MemoryDirectorySnapshot>,
    private readonly apply: (memory: MemoryDirectorySnapshot, isCurrent: () => boolean) => void
  ) {}

  dispose(): void {
    this.active = false;
    this.request += 1;
  }

  async refresh(): Promise<void> {
    // A read admitted during clear must observe the completed mutation.
    while (this.clearing) await this.clearing.catch(() => undefined);
    if (!this.active) return;
    const request = ++this.request;
    const memory = await this.load();
    this.publish(memory, request);
  }

  async cruiseCompleted(status: CruiseStatusView): Promise<void> {
    if (status.projectId !== this.projectId || !status.lastCompletedAt
      || status.lastCompletedAt === this.lastCruiseCompletion) return;
    this.lastCruiseCompletion = status.lastCompletedAt;
    await this.refresh();
  }

  async clear(memory: MemoryDirectorySnapshot): Promise<void> {
    if (!this.active) return;
    if (this.clearing) return this.clearing;
    const request = ++this.request;
    const operation = this.clearSnapshot(memory).then((cleared) => this.publish(cleared, request));
    this.clearing = operation;
    try {
      await operation;
    } catch (cause) {
      // A stale clear is not retried: reload for the author's next decision.
      if (this.clearing === operation) this.clearing = null;
      await this.refresh().catch(() => undefined);
      throw cause;
    } finally {
      if (this.clearing === operation) this.clearing = null;
    }
  }

  private publish(memory: MemoryDirectorySnapshot, request: number): void {
    // React preserves dispatch order. A newer pending read must not invalidate
    // an already accepted snapshot (especially a completed clear) if it fails.
    if (this.active && this.request === request) this.apply(memory, () => this.active);
  }
}
