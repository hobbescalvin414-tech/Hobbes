import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { contextModeSchema, providerIds, type ContextMode, type ModelProvider } from "../shared/modelSettings";

export type StoredModelSettings = {
  contextMode?: ContextMode;
  revision: number;
  provider: ModelProvider;
  baseURL: string;
  model: string;
  apiKey: string;
  authentication?: "api-key" | "none";
  customEndpointConfirmed?: boolean;
  activatedAt?: string;
  verification?: { fingerprint: string; checkedAt: string; profileVersion: string };
  migration?: string;
};
export type ModelKeyEncryption = {
  available(): Promise<boolean>;
  encrypt(value: string): Promise<Buffer>;
  decrypt(value: Buffer): Promise<string>;
};
export class ModelSettingsStoreError extends Error {
  constructor(readonly code: "storage" | "conflict" | "cancelled" = "storage") {
    super(code === "cancelled" ? "Model settings save was cancelled." : code === "conflict" ? "Model settings changed. Reload and try again." : "Model settings could not be securely stored or read.");
    this.name = "ModelSettingsStoreError";
  }
}
const metadataSchema = z.object({
  contextMode: contextModeSchema.optional(),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  provider: z.enum(providerIds),
  baseURL: z.string().min(1).max(2048),
  model: z.string().min(1).max(200),
  authentication: z.enum(["api-key", "none"]).optional(),
  customEndpointConfirmed: z.boolean().optional(),
  activatedAt: z.string().datetime().optional(),
  verification: z.object({ fingerprint: z.string().min(1).max(256), checkedAt: z.string().datetime(), profileVersion: z.string().min(1).max(100) }).strict().optional(),
  migration: z.string().max(256).optional()
}).strict();
const diskSchema = metadataSchema.extend({ encryptedKey: z.string().max(48_000).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/) }).strict();
const MAX_BYTES = 64 * 1024;
const PENDING = "legacy-cleanup-pending:";
const queues = new Map<string, Promise<unknown>>();
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function checkCancelled(signal?: AbortSignal): void { if (signal?.aborted) throw new ModelSettingsStoreError("cancelled"); }

/** Device-local main-process store. Never pass its decrypted return value to Renderer. */
export class ModelSettingsStore {
  readonly path: string;
  private durability: "unknown" | "synced" | "uncertain" = "unknown";
  /** A committed rename remains visible even when directory fsync cannot establish crash durability. */
  get lastWriteDurability(): "unknown" | "synced" | "uncertain" { return this.durability; }
  private readonly legacyPath?: string;
  constructor(path: string, private readonly encryption: ModelKeyEncryption, legacyPath?: string) {
    this.path = resolve(path);
    this.legacyPath = legacyPath === undefined ? undefined : resolve(legacyPath);
  }
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = queues.get(this.path) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation).catch((error: unknown) => {
      throw error instanceof ModelSettingsStoreError ? error : new ModelSettingsStoreError();
    });
    queues.set(this.path, next);
    void next.finally(() => { if (queues.get(this.path) === next) queues.delete(this.path); }).catch(() => undefined);
    return next;
  }
  load(): Promise<StoredModelSettings | null> { return this.run(() => this.read()); }
  save(input: StoredModelSettings, expectedRevision: number, options: { signal?: AbortSignal } = {}): Promise<StoredModelSettings> {
    // Snapshot callers' mutable objects before entering the queue.
    let snapshot: StoredModelSettings;
    try { snapshot = structuredClone(input); } catch { return Promise.reject(new ModelSettingsStoreError()); }
    const signal = options.signal;
    return this.run(async () => this.write(snapshot, expectedRevision, signal));
  }
  private async checkParents(path: string): Promise<void> {
    let current = dirname(path);
    while (true) {
      try {
        const info = await lstat(current);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new ModelSettingsStoreError();
      } catch (error) { if (!missing(error)) throw error; }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  private async directory(path: string, create: boolean): Promise<boolean> {
    await this.checkParents(path);
    const directory = dirname(path);
    if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
    let info;
    try { info = await lstat(directory); } catch (error) { if (missing(error)) return false; throw error; }
    if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== "win32" && ((info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.()))) throw new ModelSettingsStoreError();
    return true;
  }
  private async readText(path: string, strictDirectory = true): Promise<string | null> {
    if (strictDirectory) { if (!await this.directory(path, false)) return null; }
    else await this.checkParents(path);
    let handle;
    // Windows has no O_NOFOLLOW. Compare the named file with the opened handle
    // before reading credentials, including when a link points at a valid file.
    let named;
    try {
      named = await lstat(path, { bigint: true });
      if (!named.isFile()) throw new ModelSettingsStoreError();
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) { if (missing(error)) return null; throw error; }
    try {
      const info = await handle.stat({ bigint: true });
      if (info.dev !== named.dev || info.ino !== named.ino) throw new ModelSettingsStoreError();
      if (!info.isFile() || info.nlink !== 1n || info.size > MAX_BYTES) throw new ModelSettingsStoreError();
      if (process.platform !== "win32" && ((info.mode & 0o777n) !== 0o600n || Number(info.uid) !== process.getuid?.())) throw new ModelSettingsStoreError();
      // A bounded read also protects against growth between stat and read.
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const result = await handle.read(buffer, length, buffer.length - length, null);
        if (!result.bytesRead) break;
        length += result.bytesRead;
      }
      if (length > MAX_BYTES) throw new ModelSettingsStoreError();
      return buffer.toString("utf8", 0, length);
    } finally { await handle.close(); }
  }
  private async read(): Promise<StoredModelSettings | null> {
    const text = await this.readText(this.path);
    if (text === null) return null;
    const { encryptedKey, ...metadata } = diskSchema.parse(JSON.parse(text));
    let apiKey = "";
    if (encryptedKey) {
      if (!await this.encryption.available()) throw new ModelSettingsStoreError();
      apiKey = await this.encryption.decrypt(Buffer.from(encryptedKey, "base64"));
      if (!apiKey || apiKey.length > 4096) throw new ModelSettingsStoreError();
    }
    return { ...metadata, apiKey };
  }
  private async syncDirectory(path: string): Promise<boolean> {
    try {
      // FlushFileBuffers needs write access to the directory handle on Windows.
      const access = process.platform === "win32" ? constants.O_RDWR : constants.O_RDONLY;
      const directory = await open(path, access | constants.O_NOFOLLOW);
      try { await directory.sync(); } finally { await directory.close(); }
      return true;
    } catch { return false; }
  }
  private async atomic(path: string, text: string, strictDirectory = true, signal?: AbortSignal): Promise<void> {
    checkCancelled(signal);
    if (Buffer.byteLength(text) > MAX_BYTES) throw new ModelSettingsStoreError();
    if (strictDirectory) await this.directory(path, true);
    else await this.checkParents(path);
    // Validate an existing target before replacement (never follow links).
    await this.readText(path, strictDirectory);
    const temporary = `${path}.${randomUUID()}.tmp`;
    let handle;
    let published = false;
    try {
      checkCancelled(signal);
      handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      await handle.writeFile(text, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      // No await between this last cancellation check and entering publication.
      // Cancellation after rename starts cannot turn a committed write into a failed save.
      checkCancelled(signal);
      await rename(temporary, path);
      published = true;
      const synced = await this.syncDirectory(dirname(path));
      if (path === this.path) this.durability = synced ? "synced" : "uncertain";
    } finally {
      await handle?.close();
      if (!published) await unlink(temporary).catch((error: unknown) => { if (!missing(error)) throw error; });
    }
  }
  private async write(input: StoredModelSettings, expectedRevision: number, signal?: AbortSignal): Promise<StoredModelSettings> {
    checkCancelled(signal);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || typeof input.apiKey !== "string" || input.apiKey.length > 4096) throw new ModelSettingsStoreError();
    const current = await this.read();
    checkCancelled(signal);
    if ((current?.revision ?? 0) !== expectedRevision) throw new ModelSettingsStoreError("conflict");
    const { apiKey, ...fields } = input;
    const metadata = metadataSchema.parse({ ...fields, revision: expectedRevision + 1,
      ...(current?.migration?.startsWith(PENDING) ? { migration: current.migration } : {}) });
    let encryptedKey = "";
    if (apiKey) {
      if (!await this.encryption.available()) throw new ModelSettingsStoreError();
      checkCancelled(signal);
      const encrypted = await this.encryption.encrypt(apiKey);
      checkCancelled(signal);
      if (!encrypted.length || await this.encryption.decrypt(encrypted) !== apiKey) throw new ModelSettingsStoreError();
      checkCancelled(signal);
      encryptedKey = encrypted.toString("base64");
    }
    const disk = diskSchema.parse({ ...metadata, encryptedKey });
    await this.atomic(this.path, JSON.stringify(disk), true, signal);
    return { ...metadata, apiKey };
  }
  migrateLegacy(): Promise<StoredModelSettings | null> {
    return this.run(async () => {
      let current = await this.read();
      if (!this.legacyPath || this.legacyPath === this.path) return current;
      if (current && !current.migration?.startsWith(PENDING)) return current;
      // Legacy userData directories may predate the private settings directory.
      // Still require owner-only legacy files and reject all symlink ancestors.
      const text = await this.readText(this.legacyPath, false);
      if (text === null) {
        if (current) return this.finishMigration(current);
        return null;
      }
      const legacy: unknown = JSON.parse(text);
      if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) throw new ModelSettingsStoreError();
      const record = legacy as Record<string, unknown>;
      if (!current) {
        const imported = z.object({ provider: z.enum(providerIds), baseURL: z.string().min(1).max(2048), model: z.string().min(1).max(200), apiKey: z.string().min(1).max(4096) }).parse(record);
        // Never import runtimeCapabilities, verification or endpoint confirmation.
        await this.write({ ...imported, revision: 0, migration: PENDING + hash(text) }, 0);
        current = await this.read();
        if (!current || current.apiKey !== imported.apiKey) throw new ModelSettingsStoreError();
      }
      if (Object.hasOwn(record, "apiKey")) {
        // Do not erase the recoverable plaintext until the encrypted file has
        // established directory durability, including after a prior interrupted import.
        if (!await this.syncDirectory(dirname(this.path))) throw new ModelSettingsStoreError();
        if (current.migration !== PENDING + hash(text)) throw new ModelSettingsStoreError();
        const rest = { ...record };
        delete rest.apiKey;
        await this.atomic(this.legacyPath, JSON.stringify(rest), false);
      }
      // A visible scrub with an unsynced directory is not a completed cleanup.
      // Retain the pending marker so the next startup confirms it before finishing.
      if (!await this.syncDirectory(dirname(this.legacyPath))) throw new ModelSettingsStoreError();
      return this.finishMigration(current);
    });
  }
  private async finishMigration(current: StoredModelSettings): Promise<StoredModelSettings> {
    // Complete the cleanup marker atomically without changing the active configuration.
    const text = await this.readText(this.path);
    const disk = diskSchema.parse(JSON.parse(text!));
    if (disk.revision !== current.revision) throw new ModelSettingsStoreError("conflict");
    const metadata = { ...disk, migration: "legacy-imported", revision: current.revision + 1 };
    diskSchema.parse(metadata);
    await this.atomic(this.path, JSON.stringify(metadata));
    return { ...current, revision: metadata.revision, migration: metadata.migration };
  }
}
