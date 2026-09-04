import { appendFile, chmod, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { ProviderReasoningLog, ProviderReasoningLogEntry } from "../runtime/deepSeekProvider";

export function createDevelopmentReasoningLog(
  path: string,
  onEntry?: ProviderReasoningLog
): ProviderReasoningLog {
  let pending = Promise.resolve();
  return (entry: ProviderReasoningLogEntry) => {
    pending = pending.catch(() => undefined).then(async () => {
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await appendFile(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
        if (process.platform !== "win32") await chmod(path, 0o600);
      } finally {
        await onEntry?.(entry);
      }
    });
    return pending;
  };
}
