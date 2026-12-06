import { app, BrowserWindow, dialog, ipcMain, Menu, shell, Tray } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonStore } from "./store.js";
import { DownloadManager } from "./download-manager.js";
import { captureConsoleErrors, diagnostics } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let activeStore: JsonStore | null = null;
const logsDirectory = path.join(app.getPath("userData"), "logs");
diagnostics.init(logsDirectory);
captureConsoleErrors();
diagnostics.log("info", "app.start", {
  version: app.getVersion(), electron: process.versions.electron, node: process.versions.node,
  platform: process.platform, arch: process.arch, pid: process.pid
});
process.on("uncaughtExceptionMonitor", (error, origin) => {
  diagnostics.log("error", "app.uncaught", { origin, error });
});
app.on("child-process-gone", (_event, details) => diagnostics.log("error", "app.child-process-gone", details));
app.on("web-contents-created", (_event, contents) => {
  contents.on("console-message", event => {
    if (event.level !== "warning" && event.level !== "error") return;
    diagnostics.log(event.level === "error" ? "error" : "warn", "renderer.console", {
      contentsId: contents.id, message: event.message, line: event.lineNumber, source: event.sourceId
    });
  });
  contents.on("render-process-gone", (_event, details) => diagnostics.log("error", "renderer.gone", { contentsId: contents.id, ...details }));
});

async function openLogs(): Promise<void> {
  diagnostics.log("info", "logs.open");
  const error = await shell.openPath(logsDirectory);
  if (error) throw new Error(`No se pudo abrir la carpeta de registros: ${error}`);
}

function showWindow(): void {
  if (!mainWindow) return;
  mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

async function quitApplication(): Promise<void> {
  diagnostics.log("info", "app.quit.requested");
  isQuitting = true;
  await activeStore?.save();
  app.quit();
}

async function createWindow(): Promise<void> {
  const store = new JsonStore(path.join(app.getPath("userData"), "state.json"), {
    downloadDirectory: app.getPath("downloads"),
    concurrentDownloads: 2,
    speedLimitKbps: 0,
    startAutomatically: true
  });
  await store.load();
  diagnostics.log("info", "state.loaded", { downloads: store.downloads.length });
  await store.save();
  const manager = new DownloadManager(store);
  activeStore = store;

  mainWindow = new BrowserWindow({
    width: 1220,
    height: 780,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: "#0d111a",
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#0d111a", symbolColor: "#dbe5ff", height: 44 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  manager.on("changed", state => mainWindow?.webContents.send("state:changed", state));
  ipcMain.handle("state:get", () => manager.snapshot());
  ipcMain.handle("downloads:add", (_event, text: string) => manager.add(text));
  ipcMain.handle("downloads:action", async (_event, action: string, id?: string, extra?: unknown) => {
    if (action === "start" && id) await manager.start(id);
    else if (action === "pause" && id) manager.pause(id);
    else if (action === "retry" && id) await manager.retry(id);
    else if (action === "remove" && id) await manager.remove(id, Boolean(extra));
    else if (action === "reorder" && id && extra && typeof extra === "object") {
      const destination = extra as { targetId?: string; after?: boolean };
      if (destination.targetId) manager.reorder(id, destination.targetId, Boolean(destination.after));
    }
    else if (action === "clearCompleted") await manager.clearCompleted();
    return manager.snapshot();
  });
  ipcMain.handle("settings:update", (_event, patch) => manager.updateSettings(patch));
  ipcMain.handle("directory:choose", async () => {
    const result = await dialog.showOpenDialog(mainWindow!, { properties: ["openDirectory", "createDirectory"] });
    return result.filePaths[0];
  });
  ipcMain.handle("path:open", (_event, target: string) => shell.showItemInFolder(target));
  ipcMain.handle("logs:open", () => openLogs());

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) await mainWindow.loadURL(devUrl);
  else await mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));

  if (!tray) {
    tray = new Tray(await app.getFileIcon(process.execPath, { size: "small" }));
    tray.setToolTip("NexoDescargas");
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Mostrar NexoDescargas", click: showWindow },
      { label: "Abrir registros de diagnóstico", click: () => void openLogs().catch(error => console.error(error)) },
      { type: "separator" },
      { label: "Salir completamente", click: () => void quitApplication() }
    ]));
    tray.on("click", showWindow);
    tray.on("double-click", showWindow);
  }
  manager.resumePending();

  mainWindow.on("close", event => {
    if (isQuitting) return;
    event.preventDefault();
    diagnostics.log("info", "app.hidden-to-tray");
    mainWindow?.hide();
  });
}

app.whenReady().then(createWindow);
app.on("window-all-closed", () => {
  // La aplicación permanece en la bandeja para no interrumpir descargas.
});
app.on("activate", () => {
  if (mainWindow) showWindow();
  else void createWindow();
});
app.on("before-quit", () => {
  diagnostics.log("info", "app.before-quit");
  isQuitting = true;
  void activeStore?.save();
});
app.on("quit", (_event, exitCode) => diagnostics.log("info", "app.exit", { exitCode }));
