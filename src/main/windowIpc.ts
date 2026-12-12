import { ipcMain, type BrowserWindow } from "electron";
import type { channels } from "../shared/channels";

type Channel = (typeof channels)[keyof typeof channels];

export function windowIpc(window: BrowserWindow) {
  return (channel: Channel, handle: (value: unknown) => unknown): void => {
    ipcMain.handle(channel, (event, value: unknown) => {
      if (event.sender.id !== window.webContents.id || event.senderFrame !== event.sender.mainFrame) {
        throw new Error("IPC sender is not allowed");
      }
      return handle(value);
    });
  };
}
