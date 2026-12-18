const { app, BrowserWindow, ipcMain, session, shell, systemPreferences } = require("electron");
const path = require("node:path");
const sec = require("./security");

const consoleUrl = process.env.AIVERSE_CONSOLE_URL || sec.DEFAULT_CONSOLE_URL;
// Smoke tests point at a http://localhost page; real builds only ever use https.
const origins = sec.appOrigins(consoleUrl);
const externalHosts = new Set(["aiverse.network", "api.aiverse.network"]);
const PARTITION = "persist:aiverse";

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: !process.env.AIVERSE_DESKTOP_HIDDEN,
    backgroundColor: "#0b0d12",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      additionalArguments: [`--aiverse-app-version=${app.getVersion()}`],
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  const wc = win.webContents;
  wc.on("will-navigate", (event, url) => {
    const d = sec.navigationDecision(url, origins, externalHosts);
    if (d === "allow") return;
    event.preventDefault();
    if (d === "external") shell.openExternal(url);
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (sec.navigationDecision(url, origins, externalHosts) === "external") shell.openExternal(url);
    return { action: "deny" };
  });
  wc.on("will-attach-webview", (event) => event.preventDefault());

  win.loadURL(consoleUrl);
  win.on("closed", () => { win = null; });
  return win;
}

function hardenSession() {
  const ses = session.fromPartition(PARTITION);
  ses.setPermissionRequestHandler(async (_wc, permission, cb, details) => {
    const ctx = { url: details && details.requestingUrl, mediaTypes: details && details.mediaTypes };
    if (!sec.isPermissionGranted(permission, ctx, origins)) return cb(false);
    // macOS asks the user itself; a denied or restricted state must read as denied.
    if (permission === "media" && process.platform === "darwin") {
      try { return cb(await systemPreferences.askForMediaAccess("microphone")); } catch { return cb(false); }
    }
    cb(true);
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) =>
    sec.isPermissionGranted(permission, {
      url: (details && details.requestingUrl) || requestingOrigin,
      mediaTypes: details && details.mediaType ? [details.mediaType] : undefined,
    }, origins));
}

// Sign-out wipes everything the app origin stored (token, cookies, caches).
// Only a frame on the app's own origin may ask.
function registerIpc() {
  ipcMain.handle("aiverse:sign-out", async (event) => {
    if (!sec.isAppUrl(event.senderFrame && event.senderFrame.url, origins)) return false;
    const ses = session.fromPartition(PARTITION);
    await ses.clearStorageData();
    await ses.clearCache();
    return true;
  });
}

// One window per user: a second launch focuses the first.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(() => {
    hardenSession();
    registerIpc();
    createWindow();
    if (process.env.AIVERSE_DESKTOP_SMOKE) require("./smoke-probe").run(win, app);
    const perf = require("./perf-probe");
    if (perf.enabled(process.env)) perf.run(win, app);
  });
  app.on("window-all-closed", () => app.quit());
}
