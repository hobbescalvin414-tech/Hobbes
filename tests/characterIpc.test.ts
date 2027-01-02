import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { CharacterReports } from "../src/app/characterReports";
import type { CruiseController } from "../src/app/cruise";
import { registerCharacterIpc } from "../src/main/characterIpc";
import { channels } from "../src/shared/channels";

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, input: unknown) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, handler: (event: IpcMainInvokeEvent, input: unknown) => unknown) => handlers.set(name, handler) } }));

describe("character report IPC", () => {
  it("checks active project and cancels before a queued task can cross a project switch", async () => {
    const frame = {};
    const sender = { sender: { id: 1, mainFrame: frame }, senderFrame: frame } as IpcMainInvokeEvent;
    const window = { webContents: { id: 1 } } as BrowserWindow;
    let current = "a";
    let ready!: () => void;
    const gate = new Promise<void>(resolve => { ready = resolve; });
    const reports = { start: vi.fn(), list: vi.fn(), save: vi.fn() };
    const cruise = { beginInteractive: vi.fn(() => gate), endInteractive: vi.fn() };
    const cancel = registerCharacterIpc(window, reports as unknown as CharacterReports, cruise as unknown as CruiseController, () => current);
    const request = { projectId: current, requestId: crypto.randomUUID(), name: "璇", aliases: [], perspective: "self", moment: "" };
    const start = handlers.get(channels.startCharacter)!;
    expect(() => start(sender, { ...request, projectId: "b" })).toThrow("项目已切换");
    expect(() => start(sender, { ...request, extra: "ignored" })).toThrow();
    expect(() => handlers.get(channels.characterHistory)!(sender, { projectId: "b" })).toThrow();
    const pending = start(sender, request);
    expect(() => start(sender, request)).toThrow("正在生成");
    const stopped = cancel();
    current = "b";
    ready();
    await expect(pending).rejects.toThrow("项目已切换");
    await stopped;
    expect(reports.start).not.toHaveBeenCalled();
    expect(cruise.endInteractive).toHaveBeenCalledExactlyOnceWith("a");
  });
});
