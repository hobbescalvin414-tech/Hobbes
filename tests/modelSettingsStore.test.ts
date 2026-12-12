import { createCipheriv, createDecipheriv } from "node:crypto";
import type * as FsPromises from "node:fs/promises";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFileSymlink } from "./fileSymlink";
import { ModelSettingsStore, ModelSettingsStoreError, type ModelKeyEncryption, type StoredModelSettings } from "../src/main/modelSettingsStore";

const failures = vi.hoisted(() => ({ rename: false, directorySync: false, beforePublish: null as (() => void) | null, duringPublish: null as (() => void) | null }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FsPromises>();
  return { ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if ((await handle.stat()).isDirectory() && failures.directorySync) handle.sync = async () => { throw new Error("directory sync failed"); };
      if (typeof args[0] === "string" && args[0].endsWith(".tmp")) {
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); failures.beforePublish?.(); };
      }
      return handle;
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (failures.rename) throw new Error("synthetic disk failure with private details");
      failures.duringPublish?.();
      return actual.rename(...args);
    }
  };
});
const directories: string[] = [];
afterEach(async () => { failures.rename = false; failures.directorySync = false; failures.beforePublish = null; failures.duringPublish = null; await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function fixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "hobbes-model-store-test-")));
  directories.push(directory);
  await chmod(directory, 0o700);
  return { directory, path: join(directory, "settings.json"), legacy: join(directory, "config.json") };
}
// Test-only encryption: no OS credentials, real keys, project files or network access.
function encryption(): ModelKeyEncryption {
  const key = Buffer.alloc(32, 13);
  return {
    async available() { return true; },
    async encrypt(value) {
      const cipher = createCipheriv("aes-256-gcm", key, Buffer.alloc(12, 17));
      const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([cipher.getAuthTag(), bytes]);
    },
    async decrypt(value) {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.alloc(12, 17));
      decipher.setAuthTag(value.subarray(0, 16));
      return Buffer.concat([decipher.update(value.subarray(16)), decipher.final()]).toString("utf8");
    }
  };
}
const draft = (): StoredModelSettings => ({ revision: 0, provider: "deepseek", baseURL: "https://api.example.invalid", model: "synthetic-model", apiKey: "synthetic-secret-never-live" });

describe("ModelSettingsStore", () => {
  it("treats absent settings as normal and creates private encrypted storage", async () => {
    const { directory } = await fixture();
    const path = join(directory, "private", "settings.json");
    const store = new ModelSettingsStore(path, encryption());
    expect(await store.load()).toBeNull();
    const saved = await store.save(draft(), 0);
    expect(saved.revision).toBe(1);
    expect(await new ModelSettingsStore(path, encryption()).load()).toEqual(saved);
    const text = await readFile(path, "utf8");
    expect(text).not.toContain(draft().apiKey);
    expect(text).not.toContain('"apiKey"');
    expect(JSON.parse(text).encryptedKey).toBeTruthy();
    if (process.platform !== "win32") {
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      expect((await lstat(join(directory, "private"))).mode & 0o777).toBe(0o700);
    }
    expect(await readdir(join(directory, "private"))).toEqual(["settings.json"]);
  });

  it("round-trips activation time and rejects invalid dates", async () => {
    const { path } = await fixture();
    const store = new ModelSettingsStore(path, encryption());
    const activatedAt = "2026-09-24T00:00:00.000Z";
    const saved = await store.save({ ...draft(), activatedAt }, 0);
    expect(await new ModelSettingsStore(path, encryption()).load()).toEqual(saved);
    expect(JSON.parse(await readFile(path, "utf8")).activatedAt).toBe(activatedAt);
    await expect(store.save({ ...saved, activatedAt: "bad-date" }, 1)).rejects.toThrow(ModelSettingsStoreError);
    expect((await store.load())?.revision).toBe(1);
  });

  it("cancels queued saves before consulting encryption", async () => {
    const { path } = await fixture();
    const encrypt = vi.fn(encryption().encrypt);
    const controller = new AbortController();
    controller.abort(new Error("private cancellation reason"));
    const store = new ModelSettingsStore(path, { ...encryption(), encrypt });
    await expect(store.save(draft(), 0, { signal: controller.signal })).rejects.toMatchObject({ code: "cancelled", message: "Model settings save was cancelled." });
    expect(encrypt).not.toHaveBeenCalled();
    expect(await store.load()).toBeNull();
  });

  it("cancels after encryption or immediately before publication without replacing settings", async () => {
    const { directory, path } = await fixture();
    const saved = await new ModelSettingsStore(path, encryption()).save(draft(), 0);
    const before = await readFile(path, "utf8");
    const controller = new AbortController();
    const good = encryption();
    const cancelDuringEncryption = { ...good, async encrypt(value: string) { const result = await good.encrypt(value); controller.abort(); return result; } };
    await expect(new ModelSettingsStore(path, cancelDuringEncryption).save(saved, 1, { signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
    const beforeRename = new AbortController();
    failures.beforePublish = () => beforeRename.abort();
    await expect(new ModelSettingsStore(path, good).save(saved, 1, { signal: beforeRename.signal })).rejects.toMatchObject({ code: "cancelled" });
    expect(await readFile(path, "utf8")).toBe(before);
    expect(await readdir(directory)).toEqual(["settings.json"]);
  });

  it("reports a committed save when cancellation arrives after publication starts", async () => {
    const { path } = await fixture();
    const controller = new AbortController();
    failures.duringPublish = () => controller.abort();
    const store = new ModelSettingsStore(path, encryption());
    const saved = await store.save(draft(), 0, { signal: controller.signal });
    expect(controller.signal.aborted).toBe(true);
    expect(await new ModelSettingsStore(path, encryption()).load()).toEqual(saved);
  });

  it("keeps the returned revision consistent after directory fsync failure", async () => {
    const { path } = await fixture();
    const store = new ModelSettingsStore(path, encryption());
    failures.directorySync = true;
    const saved = await store.save(draft(), 0);
    expect(store.lastWriteDurability).toBe("uncertain");
    expect(await new ModelSettingsStore(path, encryption()).load()).toEqual(saved);
    failures.directorySync = false;
    expect(await store.save(saved, saved.revision)).toMatchObject({ revision: 2 });
    expect(store.lastWriteDurability).toBe("synced");
  });

  it("retains the legacy key if the encrypted import lacks confirmed directory durability", async () => {
    const { path, legacy } = await fixture();
    const text = JSON.stringify(draft());
    await writeFile(legacy, text, { mode: 0o600 });
    failures.directorySync = true;
    await expect(new ModelSettingsStore(path, encryption(), legacy).migrateLegacy()).rejects.toThrow(ModelSettingsStoreError);
    expect(await readFile(legacy, "utf8")).toBe(text);
    expect((await new ModelSettingsStore(path, encryption()).load())?.migration).toContain("legacy-cleanup-pending:");
    failures.directorySync = false;
    expect(await new ModelSettingsStore(path, encryption(), legacy).migrateLegacy()).toMatchObject({ migration: "legacy-imported" });
    expect(JSON.parse(await readFile(legacy, "utf8"))).not.toHaveProperty("apiKey");
  });

  it("keeps migration pending when the plaintext scrub has uncertain crash durability", async () => {
    const { path, legacy } = await fixture();
    await writeFile(legacy, JSON.stringify(draft()), { mode: 0o600 });
    let publications = 0;
    failures.duringPublish = () => { if (++publications === 2) failures.directorySync = true; };
    await expect(new ModelSettingsStore(path, encryption(), legacy).migrateLegacy()).rejects.toThrow(ModelSettingsStoreError);
    expect(JSON.parse(await readFile(legacy, "utf8"))).not.toHaveProperty("apiKey");
    expect((await new ModelSettingsStore(path, encryption()).load())?.migration).toContain("legacy-cleanup-pending:");
    failures.directorySync = false;
    failures.duringPublish = null;
    expect(await new ModelSettingsStore(path, encryption(), legacy).migrateLegacy()).toMatchObject({ migration: "legacy-imported" });
  });

  it("serializes CAS across instances and ignores the supplied revision", async () => {
    const { path } = await fixture();
    const first = new ModelSettingsStore(path, encryption());
    const second = new ModelSettingsStore(path, encryption());
    const results = await Promise.allSettled([first.save({ ...draft(), revision: 900 }, 0), second.save({ ...draft(), model: "second" }, 0)]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(results[1]).toMatchObject({ reason: { code: "conflict" } });
    expect(await second.load()).toMatchObject({ revision: 1, model: "synthetic-model" });
    expect(await second.save({ ...draft(), revision: 0 }, 1)).toMatchObject({ revision: 2 });
  });

  it("deletes the key durably and never reloads it from a legacy file", async () => {
    const { path, legacy } = await fixture();
    await writeFile(legacy, JSON.stringify(draft()), { mode: 0o600 });
    const store = new ModelSettingsStore(path, encryption(), legacy);
    const saved = await store.save(draft(), 0);
    const deleted = await store.save({ ...saved, apiKey: "", verification: undefined }, 1);
    expect(deleted).toMatchObject({ revision: 2, apiKey: "" });
    expect(JSON.parse(await readFile(path, "utf8")).encryptedKey).toBe("");
    expect(await new ModelSettingsStore(path, encryption(), legacy).migrateLegacy()).toEqual(deleted);
  });

  it("leaves the previous revision intact when encryption is unavailable or fails", async () => {
    const { path } = await fixture();
    const good = encryption();
    const saved = await new ModelSettingsStore(path, good).save(draft(), 0);
    const before = await readFile(path, "utf8");
    const unavailable = { ...good, async available() { return false; } };
    await expect(new ModelSettingsStore(path, unavailable).save({ ...saved, model: "new" }, 1)).rejects.toThrow(ModelSettingsStoreError);
    const failing = { ...good, async encrypt(): Promise<Buffer> { throw new Error("synthetic-secret-never-live /private/path"); } };
    const error = await new ModelSettingsStore(path, failing).save({ ...saved, model: "new" }, 1).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ModelSettingsStoreError);
    expect(String(error)).not.toMatch(/synthetic-secret|private\/path/);
    expect((error as Error).cause).toBeUndefined();
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("preserves the committed revision and removes temporary files when atomic rename fails", async () => {
    const { directory, path } = await fixture();
    const store = new ModelSettingsStore(path, encryption());
    const saved = await store.save(draft(), 0);
    const before = await readFile(path, "utf8");
    failures.rename = true;
    await expect(store.save({ ...saved, model: "replacement" }, 1)).rejects.toThrow(ModelSettingsStoreError);
    failures.rename = false;
    expect(await readFile(path, "utf8")).toBe(before);
    expect(await readdir(directory)).toEqual(["settings.json"]);
    expect(await store.load()).toEqual(saved);
    expect(await store.save({ ...saved, model: "replacement" }, 1)).toMatchObject({ revision: 2 });
  });

  it("rejects encryption that cannot be decrypted before replacing the file", async () => {
    const { path } = await fixture();
    const bad = { ...encryption(), async decrypt() { return "wrong"; } };
    await expect(new ModelSettingsStore(path, bad).save(draft(), 0)).rejects.toThrow(ModelSettingsStoreError);
    expect(await new ModelSettingsStore(path, encryption()).load()).toBeNull();
  });

  it("rejects a file symlink pointing to valid settings", async (context) => {
    const { directory, path } = await fixture();
    const target = join(directory, "target.json");
    await new ModelSettingsStore(target, encryption()).save(draft(), 0);
    const before = await readFile(target, "utf8");
    await createFileSymlink(context, target, path);
    await expect(new ModelSettingsStore(path, encryption()).load()).rejects.toThrow(ModelSettingsStoreError);
    await expect(new ModelSettingsStore(path, encryption()).save(draft(), 0)).rejects.toThrow(ModelSettingsStoreError);
    expect(await readFile(target, "utf8")).toBe(before);
  });

  it("rejects broad permissions, oversized and malformed files with generic errors", async () => {
    const { directory, path } = await fixture();
    await writeFile(path, "x".repeat(65_537), { mode: 0o600 });
    await expect(new ModelSettingsStore(path, encryption()).load()).rejects.toThrow(ModelSettingsStoreError);
    await writeFile(path, '{"apiKey":"synthetic-secret-never-live"}');
    await expect(new ModelSettingsStore(path, encryption()).load()).rejects.toThrow("could not be securely");
    if (process.platform !== "win32") {
      await chmod(path, 0o644);
      await expect(new ModelSettingsStore(path, encryption()).load()).rejects.toThrow(ModelSettingsStoreError);
      await chmod(path, 0o600);
      await chmod(directory, 0o755);
      await expect(new ModelSettingsStore(path, encryption()).load()).rejects.toThrow(ModelSettingsStoreError);
    }
  });

  it("rejects a symlinked directory", async () => {
    const { directory } = await fixture();
    await mkdir(join(directory, "actual"), { mode: 0o700 });
    await symlink(join(directory, "actual"), join(directory, "link"), process.platform === "win32" ? "junction" : "dir");
    await expect(new ModelSettingsStore(join(directory, "link", "settings.json"), encryption()).save(draft(), 0)).rejects.toThrow(ModelSettingsStoreError);
  });

  it("imports a recognized legacy provider unverified and scrubs only its key", async () => {
    const { path, legacy } = await fixture();
    const old = { ...draft(), maxRetries: 2, runtimeCapabilities: { nativeTools: true }, other: "preserve" };
    await writeFile(legacy, JSON.stringify(old), { mode: 0o600 });
    const store = new ModelSettingsStore(path, encryption(), legacy);
    const result = await store.migrateLegacy();
    expect(result).toMatchObject({ provider: "deepseek", apiKey: old.apiKey, migration: "legacy-imported", revision: 2 });
    expect(result).not.toHaveProperty("verification");
    expect(result).not.toHaveProperty("runtimeCapabilities");
    const remaining = JSON.parse(await readFile(legacy, "utf8"));
    expect(remaining).toEqual({ revision: old.revision, provider: old.provider, baseURL: old.baseURL, model: old.model, maxRetries: 2, runtimeCapabilities: old.runtimeCapabilities, other: "preserve" });
    expect(await new ModelSettingsStore(path, encryption(), legacy).migrateLegacy()).toEqual(result);
  });

  it("does not erase legacy credentials if encryption or read-back verification fails", async () => {
    const { path, legacy } = await fixture();
    const text = JSON.stringify(draft());
    await writeFile(legacy, text, { mode: 0o600 });
    const good = encryption();
    const unavailable = { ...good, async available() { return false; } };
    await expect(new ModelSettingsStore(path, unavailable, legacy).migrateLegacy()).rejects.toThrow(ModelSettingsStoreError);
    expect(await readFile(legacy, "utf8")).toBe(text);
    let decryptions = 0;
    const failReadBack = { ...good, async decrypt(buffer: Buffer) {
      if (++decryptions === 2) throw new Error("read back failed");
      return good.decrypt(buffer);
    } };
    await expect(new ModelSettingsStore(path, failReadBack, legacy).migrateLegacy()).rejects.toThrow(ModelSettingsStoreError);
    expect(await readFile(legacy, "utf8")).toBe(text);
    expect((await new ModelSettingsStore(path, good).load())?.migration).toContain("legacy-cleanup-pending:");
    expect(await new ModelSettingsStore(path, good, legacy).migrateLegacy()).toMatchObject({ migration: "legacy-imported", apiKey: draft().apiKey });
    expect(JSON.parse(await readFile(legacy, "utf8"))).not.toHaveProperty("apiKey");
  });

  it("refuses to scrub legacy data changed since the pending import", async () => {
    const { path, legacy } = await fixture();
    await writeFile(legacy, JSON.stringify(draft()), { mode: 0o600 });
    const good = encryption();
    let decryptions = 0;
    const failReadBack = { ...good, async decrypt(buffer: Buffer) { if (++decryptions === 2) throw new Error("stop"); return good.decrypt(buffer); } };
    await expect(new ModelSettingsStore(path, failReadBack, legacy).migrateLegacy()).rejects.toThrow();
    const replacement = JSON.stringify({ ...draft(), apiKey: "different-synthetic-key" });
    await writeFile(legacy, replacement);
    const restarted = new ModelSettingsStore(path, good, legacy);
    await expect(restarted.migrateLegacy()).rejects.toThrow(ModelSettingsStoreError);
    expect(await readFile(legacy, "utf8")).toBe(replacement);
    expect(await restarted.load()).toMatchObject({ apiKey: draft().apiKey });
  });

  it("recovers pending cleanup after key deletion without reviving that key", async () => {
    const { path, legacy } = await fixture();
    await writeFile(legacy, JSON.stringify(draft()), { mode: 0o600 });
    const good = encryption();
    let decryptions = 0;
    const failReadBack = { ...good, async decrypt(buffer: Buffer) { if (++decryptions === 2) throw new Error("stop"); return good.decrypt(buffer); } };
    await expect(new ModelSettingsStore(path, failReadBack, legacy).migrateLegacy()).rejects.toThrow();
    const restarted = new ModelSettingsStore(path, good, legacy);
    const current = (await restarted.load())!;
    await restarted.save({ ...current, apiKey: "", migration: undefined }, current.revision);
    expect(await restarted.migrateLegacy()).toMatchObject({ apiKey: "", migration: "legacy-imported" });
    expect(JSON.parse(await readFile(legacy, "utf8"))).not.toHaveProperty("apiKey");
  });

  it("does not import unknown providers with self-declared capabilities", async () => {
    const { path, legacy } = await fixture();
    await writeFile(legacy, JSON.stringify({ ...draft(), provider: "untrusted", runtimeCapabilities: { nativeTools: true } }), { mode: 0o600 });
    await expect(new ModelSettingsStore(path, encryption(), legacy).migrateLegacy()).rejects.toThrow(ModelSettingsStoreError);
    expect(await new ModelSettingsStore(path, encryption()).load()).toBeNull();
    expect(JSON.parse(await readFile(legacy, "utf8"))).toHaveProperty("apiKey");
  });
});
