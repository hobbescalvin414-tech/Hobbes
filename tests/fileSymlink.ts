import { symlink } from "node:fs/promises";
import type { TestContext } from "vitest";

export async function createFileSymlink(context: TestContext, target: string, path: string): Promise<void> {
  try {
    await symlink(target, path, "file");
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      context.skip("This Windows account cannot create file symlinks.");
    }
    throw error;
  }
}
