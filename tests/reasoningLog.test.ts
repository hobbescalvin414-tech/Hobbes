import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDevelopmentReasoningLog } from "../src/main/reasoningLog";

describe("development reasoning log", () => {
  const folders: string[] = [];

  afterEach(async () => {
    await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
  });

  it("appends local NDJSON with private file permissions", async () => {
    const folder = await mkdtemp(join(tmpdir(), "hobbes-reasoning-log-"));
    folders.push(folder);
    const path = join(folder, "logs", "reasoning.ndjson");
    const append = createDevelopmentReasoningLog(path);

    await append({
      occurredAt: "2026-09-02T00:00:00.000Z",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      invocationId: "invocation",
      requestId: "request",
      attempt: 1,
      status: "failed",
      finishReason: "length",
      errorCode: "provider-contract",
      chunks: 2,
      reasoningContent: "synthetic reasoning"
    });

    expect(JSON.parse((await readFile(path, "utf8")).trim())).toMatchObject({
      status: "failed",
      reasoningContent: "synthetic reasoning"
    });
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});
