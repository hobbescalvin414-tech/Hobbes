import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import type { RuntimeReviewService } from "../src/app/runtimeReview";
import type { CruiseController } from "../src/app/cruise";
import { channels } from "../src/shared/channels";
import { registerReviewIpc } from "../src/main/reviewIpc";

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, value: unknown) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, handler: (event: IpcMainInvokeEvent, value: unknown) => unknown) => handlers.set(name, handler) } }));
const frame = {};
const event = { sender: { id: 1, mainFrame: frame }, senderFrame: frame } as IpcMainInvokeEvent;
const window = { webContents: { id: 1, isDestroyed: () => false, send: vi.fn() } } as unknown as BrowserWindow;
const input = { projectId: "project", requestId: "request", scope: "full" };
const invoke = (channel: string, value: unknown, sender = event) => handlers.get(channel)!(sender, value);
function setup(begin = vi.fn(async (): Promise<void> => undefined), start = vi.fn(async (_input: unknown, signal?: AbortSignal) => {
  if (signal?.aborted) throw new Error("cancelled");
  return { content: "review" };
})) {
  const end = vi.fn();
  const cancel = registerReviewIpc(window, { start } as unknown as RuntimeReviewService,
    { beginInteractive: begin, endInteractive: end } as unknown as CruiseController);
  return { cancel, start, begin, end };
}

describe("review IPC lifecycle", () => {
  beforeEach(() => handlers.clear());
  it("keeps history reads project-scoped and retries saves only by server-owned session id", () => {
    const list = vi.fn(() => []);
    const save = vi.fn(() => ({ saved: true }));
    registerReviewIpc(window, { list, save } as unknown as RuntimeReviewService, {} as CruiseController);
    expect(invoke(channels.listReviewReports, { projectId: "project" })).toEqual([]);
    expect(list).toHaveBeenCalledExactlyOnceWith("project");
    expect(invoke(channels.saveReviewReport, { projectId: "project", sessionId: "report" })).toEqual({ saved: true });
    expect(save).toHaveBeenCalledExactlyOnceWith("project", "report");
    expect(() => invoke(channels.saveReviewReport, { projectId: "project", sessionId: "report", content: "forged" })).toThrow();
    expect(() => invoke(channels.listReviewReports, { projectId: "project" }, { ...event, senderFrame: {} } as IpcMainInvokeEvent)).toThrow("sender");
  });
  it("rejects untrusted senders before starting any work", async () => {
    const { start, begin } = setup();
    await expect(invoke(channels.startReview, input, { ...event, senderFrame: {} } as IpcMainInvokeEvent)).rejects.toThrow("sender");
    expect(start).not.toHaveBeenCalled(); expect(begin).not.toHaveBeenCalled();
  });
  it("accepts revision feedback but never renderer-supplied report content", async () => {
    const { start, begin } = setup();
    await expect(invoke(channels.startReview, { ...input, revision: { reportId: "old", feedback: "  " } })).rejects.toThrow();
    await expect(invoke(channels.startReview, { ...input, revision: { reportId: "old", feedback: "重写", content: "forged" } })).rejects.toThrow();
    expect(begin).not.toHaveBeenCalled();
    await invoke(channels.startReview, { ...input, revision: { reportId: "old", feedback: "  修正误读  " } });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ revision: { reportId: "old", feedback: "修正误读" } }), expect.any(AbortSignal), expect.any(Function));
  });
  it("waits for preemption and releases interaction after completion", async () => {
    let release!: () => void;
    const { start, end } = setup(vi.fn(() => new Promise<void>((resolve) => { release = resolve; })));
    const result = invoke(channels.startReview, input);
    expect(start).not.toHaveBeenCalled();
    release();
    await expect(result).resolves.toEqual({ content: "review" });
    expect(end).toHaveBeenCalledExactlyOnceWith("project");
  });
  it("cancels a request while it is still waiting for cruise preemption", async () => {
    let release!: () => void;
    const { end, cancel } = setup(vi.fn(() => new Promise<void>((resolve) => { release = resolve; })));
    const result = invoke(channels.startReview, input);
    const rejected = expect(result).rejects.toThrow("cancelled");
    invoke(channels.cancelReview, { requestId: "request" });
    release();
    await rejected;
    await cancel();
    expect(end).toHaveBeenCalledExactlyOnceWith("project");
  });
  it("does not release a different interaction when admission is rejected", async () => {
    const { start, end } = setup(vi.fn(async () => { throw new Error("Interactive work is already active"); }));
    await expect(invoke(channels.startReview, input)).rejects.toThrow("already active");
    expect(start).not.toHaveBeenCalled(); expect(end).not.toHaveBeenCalled();
  });
  it("always settles cleanup even when status projection fails", async () => {
    const { end, cancel } = setup();
    end.mockImplementation(() => { throw new Error("status persistence"); });
    await expect(invoke(channels.startReview, input)).rejects.toThrow("status persistence");
    await cancel();
    end.mockReset();
    await expect(invoke(channels.startReview, input)).resolves.toEqual({ content: "review" });
  });
});
