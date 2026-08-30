import type { ExecutionJournal, ExecutionJournalEvent } from "./types";

export class MemoryExecutionJournal implements ExecutionJournal {
  private readonly events: ExecutionJournalEvent[] = [];

  async append(event: ExecutionJournalEvent): Promise<void> {
    if (this.events.some((existing) => existing.eventId === event.eventId)) return;
    const previous = this.events.filter((existing) => existing.invocationId === event.invocationId).at(-1);
    if (previous && event.sequence !== previous.sequence + 1) {
      throw new Error(`Journal sequence must follow ${previous.sequence}`);
    }
    this.events.push(structuredClone(event));
  }

  async read(invocationId: string): Promise<readonly ExecutionJournalEvent[]> {
    return this.events.filter((event) => event.invocationId === invocationId).map((event) => structuredClone(event));
  }
}
