import { describe, expect, it } from "vitest";
import { startStuckSchema } from "../src/shared/ipc";

describe("IPC schemas", () => {
  it("rejects an empty selection", () => {
    const result = startStuckSchema.safeParse({
      documentId: "chapter-1",
      from: 4,
      to: 4,
      quote: ""
    });

    expect(result.success).toBe(false);
  });
});
