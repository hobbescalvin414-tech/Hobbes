import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { parseDeveloperLogEvent as ParseDeveloperLogEvent } from "../src/preload/index";

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() }
}));

describe("preload", () => {
  let parseDeveloperLogEvent: typeof ParseDeveloperLogEvent;

  beforeAll(async () => {
    ({ parseDeveloperLogEvent } = await import("../src/preload/index"));
  });

  it("does not runtime-import the shared IPC schema module", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/preload/index.ts", import.meta.url)), "utf8");
    expect(source).toMatch(/import type \{ HobbesApi \} from "\.\.\/shared\/ipc";/);
    expect(source).not.toMatch(/import(?! type)[^;]*from "\.\.\/shared\/ipc"/);
  });

  it("strictly parses developer log events without Zod", () => {
    const event = {
      id: "event-1",
      occurredAt: "2026-09-04T12:00:00.000Z",
      source: "reasoning",
      kind: "reasoning.completed",
      summary: "思考完成",
      invocationId: "invocation-1",
      level: "info",
      detail: { chunks: 3, messages: ["one", "two"], finishReason: null }
    };

    expect(parseDeveloperLogEvent(event)).toBe(event);
    expect(() => parseDeveloperLogEvent({ ...event, source: "unknown" })).toThrow("Invalid developer log event");
    expect(() => parseDeveloperLogEvent({ ...event, rawApiKey: "secret" })).toThrow("Invalid developer log event");
    expect(() => parseDeveloperLogEvent({ ...event, detail: { invalid: undefined } })).toThrow("Invalid developer log event");
  });
});
