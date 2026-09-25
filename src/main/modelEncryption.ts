import { safeStorage } from "electron";
import type { ModelKeyEncryption } from "./modelSettingsStore";

export const modelEncryption: ModelKeyEncryption = {
  async available() {
    // Do not silently persist secrets using Linux's hard-coded fallback password.
    if (process.platform === "linux" && ["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend())) return false;
    return safeStorage.isAsyncEncryptionAvailable();
  },
  encrypt(value) { return safeStorage.encryptStringAsync(value); },
  async decrypt(value) { return (await safeStorage.decryptStringAsync(value)).result; }
};
