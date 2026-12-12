import { app, BrowserWindow, Menu, screen, shell } from "electron";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";

function readBounds(path: string) {
  try {
    const { x, y, width, height, maximized } = JSON.parse(readFileSync(path, "utf8"));
    if ([x, y, width, height].every(Number.isInteger) && screen.getAllDisplays().some(({ workArea: area }) =>
      x + width > area.x + 120 && x < area.x + area.width - 120 && y >= area.y - 8 && y < area.y + area.height - 60
    )) return { x, y, width, height, maximized: !!maximized };
  } catch { /* First launch uses the default size. */ }
  return { width: 1280, height: 820, maximized: false };
}

export function createWindow(): BrowserWindow {
  const path = join(app.getPath("userData"), "window.json");
  const { maximized, ...bounds } = readBounds(path);
  const window = new BrowserWindow({
    ...bounds,
    minWidth: 960,
    minHeight: 640,
    show: false,
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#00000000", symbolColor: "#544c41", height: 32 },
    backgroundColor: "#f6f2e9",
    title: "Hobbes",
    icon: join(__dirname, "../../resources/hobbes.ico"),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  window.setMenu(null);
  window.webContents.on("context-menu", (_event, params) => {
    if (!params.isEditable && !params.selectionText) return;
    const { canCut, canCopy, canPaste, canSelectAll } = params.editFlags;
    const menu = Menu.buildFromTemplate([
      { label: "剪切", role: "cut", enabled: canCut },
      { label: "复制", role: "copy", enabled: canCopy },
      { label: "粘贴", role: "paste", enabled: canPaste },
      { label: "全选", role: "selectAll", enabled: canSelectAll }
    ]);
    menu.popup({ window });
  });
  window.once("ready-to-show", () => {
    if (maximized) window.maximize();
    window.show();
  });
  window.on("close", () => {
    try {
      writeFileSync(path, JSON.stringify({ ...window.getNormalBounds(), maximized: window.isMaximized() }));
    } catch { /* Window preferences must not block closing. */ }
  });
  window.webContents.on("before-input-event", (event, input) => {
    if (input.key === "F11" && input.type === "keyDown") {
      event.preventDefault();
      if (!input.isAutoRepeat) window.setFullScreen(!window.isFullScreen());
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());

  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void window.loadFile(join(__dirname, "../renderer/index.html"));
  }
  return window;
}
