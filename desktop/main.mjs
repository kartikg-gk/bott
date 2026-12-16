// bott for the desktop: a window on a bott server, which the app starts, keeps running and
// restarts. Closing the window keeps bott in the tray, so schedules go on running.
//
// Installed, the app carries its own copy of the server and runs it with its own Node; settings
// and data live in the person's profile, made on first start with local sign-in. Run from a
// checkout (npm run desktop), it runs that checkout's server with its .env.

import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, ipcMain, Menu, nativeImage, shell, Tray } from "electron";
import { addressOf, entryOf, portOf, prepareHome, readSettings, ServerKeeper } from "./keeper.mjs";

const here = import.meta.dirname;
const installed = app.isPackaged;
const icon = nativeImage.createFromPath(join(here, "icon.png"));
const waitingPage = pathToFileURL(join(here, "waiting.html")).href;

// Google refuses to sign in inside a window that names an embedded browser.
app.userAgentFallback = app.userAgentFallback.replace(/ (Electron|bott-desktop)\/\S+/g, "");

// A checkout keeps its window state apart from an installed copy, so both can run.
if (!installed) app.setPath("userData", join(app.getPath("appData"), "bott-dev"));
// A second copy only brings the first one's window forward, and starts nothing itself.
const first = app.requestSingleInstanceLock();
if (!first) app.exit(0);

let window = null;
let tray = null;
let quitting = false;
let keeper = null;
let entry = null;
const logFile = join(app.getPath("logs"), "server.log");

/** The server to run and where its settings are, for an installed app or a checkout. */
async function makeKeeper() {
  if (installed) {
    const home = app.getPath("userData");
    const settings = await prepareHome(home);
    const port = portOf(settings);
    const address = addressOf(settings, port);
    entry = entryOf(address, settings);
    const server = join(process.resourcesPath, "server");
    return new ServerKeeper({
      root: server,
      port,
      address,
      cwd: home,
      command: process.execPath,
      env: { ELECTRON_RUN_AS_NODE: "1" },
      logFile,
      onState: (state) => show(state),
    });
  }
  const root = resolve(process.env.BOTT_HOME ?? join(here, ".."));
  const settings = readSettings(root);
  const port = portOf(settings);
  const address = addressOf(settings, port);
  entry = entryOf(address, settings);
  return new ServerKeeper({ root, port, address, logFile, onState: (state) => show(state) });
}

/** Shows bott once it is up, and the waiting page with what is happening until then. */
function show(state) {
  if (!window || !keeper) return;
  if (state.phase === "up") {
    if (!window.webContents.getURL().startsWith(keeper.url)) void window.loadURL(entry);
  } else {
    if (!window.webContents.getURL().startsWith(waitingPage)) void window.loadURL(waitingPage);
    window.webContents.send("state", state);
  }
}

function openWindow() {
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return;
  }
  window = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    title: "bott",
    icon,
    backgroundColor: "#0f1412",
    autoHideMenuBar: true,
    webPreferences: { preload: join(here, "preload.cjs"), contextIsolation: true },
  });
  // Links meant for a new tab, such as plan sign-in pages, open in the person's own browser.
  window.webContents.setWindowOpenHandler(({ url }) => {
    const web = url.startsWith("https://") || url.startsWith("http://");
    if (web) shell.openExternal(url).catch(() => {});
    return { action: "deny" };
  });
  window.webContents.on("did-finish-load", () => {
    if (keeper && window?.webContents.getURL().startsWith(waitingPage)) {
      window.webContents.send("state", keeper.state);
    }
  });
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    window?.hide();
  });
  window.on("closed", () => {
    window = null;
  });
  if (keeper) show(keeper.state);
  else void window.loadURL(waitingPage);
}

function makeTray() {
  tray = new Tray(icon.resize({ width: 16, height: 16 }));
  tray.setToolTip("bott");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open bott", click: openWindow },
      { label: "Open in browser", click: () => entry && void shell.openExternal(entry) },
      { label: "Restart bott", click: () => void keeper?.stop().then(() => keeper.retry()) },
      { label: "Show log", click: () => void shell.openPath(logFile) },
      { type: "separator" },
      { label: "Quit", click: () => app.quit() },
    ]),
  );
  tray.on("click", openWindow);
}

ipcMain.on("retry", () => void keeper?.retry());
ipcMain.on("log", () => void shell.openPath(logFile));
// The page asks for this when its session has run out: opening the entry signs it in again.
ipcMain.on("sign-in", () => {
  if (window && entry) void window.loadURL(entry);
});

app.on("second-instance", openWindow);
app.on("window-all-closed", () => {
  // bott stays in the tray; Quit there ends it.
});
app.on("before-quit", (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  void (keeper ? keeper.stop() : Promise.resolve()).finally(() => app.exit(0));
});

app.whenReady().then(async () => {
  if (!first) return;
  makeTray();
  openWindow();
  keeper = await makeKeeper();
  void keeper.start();
});
