import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { FileModelConfigSource } from "../src/main/modelConfig";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function tempPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "hobbes-config-"));
  directories.push(directory);
  return join(directory, "config.json");
}

describe("FileModelConfigSource", () => {
  it("loads a user-only local config without exposing the key in errors", async () => {
    const path = await tempPath();
    await writeFile(path, JSON.stringify({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "local-test-key"
    }), { mode: 0o600 });

    await expect(new FileModelConfigSource(path).load()).resolves.toMatchObject({
      provider: "deepseek",
      model: "deepseek-chat",
      apiKey: "local-test-key"
    });
  });

  it("reports missing, invalid, and overly broad config files clearly", async () => {
    const missing = await tempPath();
    await expect(new FileModelConfigSource(missing).load()).rejects.toThrow(`Model config not found at ${missing}`);

    const invalid = await tempPath();
    await writeFile(invalid, "{", { mode: 0o600 });
    await expect(new FileModelConfigSource(invalid).load()).rejects.toThrow("not valid JSON");

    if (process.platform !== "win32") {
      const broad = await tempPath();
      await writeFile(broad, JSON.stringify({
        provider: "deepseek",
        baseURL: "https://api.deepseek.com",
        model: "deepseek-chat",
        apiKey: "must-not-appear"
      }), { mode: 0o644 });
      await chmod(broad, 0o644);
      await expect(new FileModelConfigSource(broad).load()).rejects.toThrow("chmod 600");
      await expect(new FileModelConfigSource(broad).load()).rejects.not.toThrow("must-not-appear");
    }
  });
});
