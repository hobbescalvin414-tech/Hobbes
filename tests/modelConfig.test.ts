import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { createConfiguredRuntimeProvider, FileModelConfigSource } from "../src/main/modelConfig";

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
  it("uses the current V4 model window without requesting the maximum possible output", async () => {
    const provider = await createConfiguredRuntimeProvider({
      async load() { return { provider: "deepseek", baseURL: "https://api.deepseek.com", model: "deepseek-v4-pro", apiKey: "test" }; }
    });
    expect(provider.capabilities(provider.model)).toMatchObject({
      contextWindow: 1_000_000, maxOutputTokens: 64_000, contextWindowSource: "provider-profile"
    });
  });

  it("honors configured limits and does not guess the capacity of unknown models", async () => {
    const configuration = { provider: "deepseek", baseURL: "https://example.invalid", model: "private-model", apiKey: "test" };
    const unknown = await createConfiguredRuntimeProvider({ async load() { return configuration; } });
    expect(unknown.id).toBe("unavailable");
    const configured = await createConfiguredRuntimeProvider({
      async load() { return { ...configuration, contextWindow: 250_000, maxOutputTokens: 8_000 }; }
    });
    expect(configured.capabilities(configured.model)).toMatchObject({
      contextWindow: 250_000, maxOutputTokens: 8_000, contextWindowSource: "configured"
    });
  });

  it("validates V4 output overrides against its own model profile", async () => {
    const path = await tempPath();
    const config = { provider: "deepseek", baseURL: "https://api.deepseek.com", model: "deepseek-v4-pro", apiKey: "test" };
    await writeFile(path, JSON.stringify({ ...config, maxOutputTokens: 128_000 }), { mode: 0o600 });
    await expect(new FileModelConfigSource(path).load()).resolves.toMatchObject({ maxOutputTokens: 128_000 });
    await writeFile(path, JSON.stringify({ ...config, maxOutputTokens: 400_000 }), { mode: 0o600 });
    await expect(new FileModelConfigSource(path).load()).rejects.toThrow("maxOutputTokens");
  });

  it("requires and honors explicit capabilities for non-DeepSeek providers", async () => {
    const unavailable = await createConfiguredRuntimeProvider({
      async load() {
        return { provider: "local-compatible", baseURL: "https://example.invalid/v1", model: "model", apiKey: "secret" };
      }
    });
    expect(unavailable.id).toBe("unavailable");

    const provider = await createConfiguredRuntimeProvider({
      async load() {
        return {
          provider: "local-compatible", baseURL: "https://example.invalid/v1", model: "model", apiKey: "secret",
          runtimeCapabilities: {
            nativeTools: true,
            toolChoice: ["required" as const],
            strictJsonSchema: "best-effort" as const,
            parallelToolCalls: false,
            mixedTextAndToolBlocks: true,
            streamingToolArguments: true,
            nativeToolError: false,
            systemRole: "system" as const,
            reasoningBlocks: false,
            promptCaching: false,
            responseResume: false,
            contextWindow: 16_000,
            maxOutputTokens: 1_000,
            usage: { input: true, output: true, cacheRead: false, cacheWrite: false, cost: false }
          }
        };
      }
    });
    expect(provider.id).toBe("local-compatible");
    expect(provider.constructor.name).toBe("OpenAICompatibleChatAdapter");
    expect(provider.capabilities("model").parallelToolCalls).toBe(false);
  });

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

  it("rejects output limits that leave no input capacity", async () => {
    const path = await tempPath();
    await writeFile(path, JSON.stringify({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "local-test-key",
      contextWindow: 8_000,
      maxOutputTokens: 8_000
    }), { mode: 0o600 });

    await expect(new FileModelConfigSource(path).load()).rejects.toThrow("maxOutputTokens");
  });

  it("validates a partial DeepSeek limit override against the resolved model profile", async () => {
    const path = await tempPath();
    await writeFile(path, JSON.stringify({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "local-test-key",
      contextWindow: 32_000
    }), { mode: 0o600 });

    await expect(new FileModelConfigSource(path).load()).rejects.toThrow("maxOutputTokens");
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
