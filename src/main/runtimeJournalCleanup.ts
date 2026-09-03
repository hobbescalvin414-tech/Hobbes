import type { RuntimePersistence } from "../runtime/persistence";

const CLEANUP_INTERVAL_MS = 60 * 60 * 1_000;

type JournalCleanupTarget = Pick<RuntimePersistence, "deleteExpiredJournals">;

export async function cleanExpiredRuntimeJournals(
  target: JournalCleanupTarget,
  now: () => Date = () => new Date(),
  onError: (error: unknown) => void = reportCleanupError
): Promise<void> {
  try {
    await target.deleteExpiredJournals(now());
  } catch (error) {
    onError(error);
  }
}

export function scheduleRuntimeJournalCleanup(
  target: JournalCleanupTarget,
  options: {
    intervalMs?: number;
    now?: () => Date;
    onError?: (error: unknown) => void;
  } = {}
): () => void {
  const timer = setInterval(() => {
    void cleanExpiredRuntimeJournals(target, options.now, options.onError);
  }, options.intervalMs ?? CLEANUP_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

function reportCleanupError(error: unknown): void {
  console.warn("Runtime journal cleanup failed", error);
}
