'use strict';
// Spike for pivot.md tests 1-8: Electron + steamworks.js against Valve's Spacewar (app 480), no Steamworks account needed.
// Steam stays in the MAIN process. The renderer only talks to it through preload IPC (see preload.js).
const { app, BrowserWindow, ipcMain, session, clipboard, shell, systemPreferences, net } = require('electron');
const { runLatency } = require('./latency.js');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const APP_ID = 480; // Spacewar: free for every Steam account, has achievements

// ---- settings: CLI flag > spike-config.json in userData > default. Change them from the app, then restart FROM STEAM.
const argv = process.argv.slice(1);
const cliArg = (n) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : undefined; };
const cfgPath = path.join(app.getPath('userData'), 'spike-config.json');
let fileCfg = {};
try { fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { /* first run */ }
const OVERLAY = cliArg('overlay') || fileCfg.overlay || 'default'; // default | noinval | off
const QUALITY = cliArg('quality') || fileCfg.quality || 'med'; // low | med | high
const LEGACY = argv.includes('--legacy-prefs') || fileCfg.legacy === true; // contextIsolation:false + nodeIntegration:true, as the steamworks.js README asks
const SELFTEST = argv.includes('--selftest');
const SOAK_S = Number(cliArg('soak') || 600);

// ---- Steam (main process)
const steam = { ok: false, error: null, name: null, steamId: null, appId: APP_ID };
let client = null;
try {
  const sw = require('steamworks.js');
  client = sw.init(APP_ID);
  steam.ok = true;
  steam.name = client.localplayer.getName();
  steam.steamId = String(client.localplayer.getSteamId().steamId64);
} catch (e) {
  steam.error = String((e && e.message) || e);
}

// ---- microphone permission bookkeeping (test 7: "no prompt loop")
const perm = { requests: [], checks: 0 };
function setupPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, cb, details) => {
    perm.requests.push({ t: Date.now(), permission, mediaTypes: details.mediaTypes || null, url: details.requestingUrl });
    cb(permission === 'media'); // only our own bundled page ever loads here
  });
  ses.setPermissionCheckHandler((_wc, permission) => { perm.checks++; return permission === 'media'; });
}

let win = null;
function createWindow() {
  win = new BrowserWindow({
    width: 1360, height: 800, backgroundColor: '#0e1216', title: 'AIVerse Steam Spike',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: !LEGACY,
      nodeIntegration: LEGACY,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  if (SELFTEST || argv.includes('--debug')) win.webContents.on('console-message', (_e, level, message, line, src) => console.log(`RENDERER[${level}] ${message} (${path.basename(String(src))}:${line})`));
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { soak: String(SOAK_S), selftest: SELFTEST ? '1' : '' } });
  return win;
}

// ---- IPC
const resultsDir = () => { const d = path.join(app.getPath('userData'), 'results'); fs.mkdirSync(d, { recursive: true }); return d; };

ipcMain.handle('env:get', async () => {
  let gpu = null;
  try { gpu = await app.getGPUInfo('basic'); } catch { /* not available yet */ }
  return {
    app: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
    platform: process.platform, arch: process.arch, osRelease: os.release(),
    cpu: (os.cpus()[0] || {}).model, cores: os.cpus().length, ramGB: Math.round(os.totalmem() / 2 ** 30),
    steam, steamEnv: { SteamAppId: process.env.SteamAppId || null, SteamGameId: process.env.SteamGameId || null, SteamDeck: process.env.SteamDeck || null, SteamOverlayGameId: process.env.SteamOverlayGameId || null },
    isDeck: process.env.SteamDeck === '1',
    settings: { overlay: OVERLAY, quality: QUALITY, legacy: LEGACY, soakSeconds: SOAK_S },
    gpu, userData: app.getPath('userData'), perm: { requests: perm.requests.length, checks: perm.checks },
    packaged: app.isPackaged,
  };
});

ipcMain.handle('sample', () => {
  const m = app.getAppMetrics();
  const kb = (x) => (x && x.workingSetSize) || 0;
  const procs = m.map((p) => ({ pid: p.pid, type: p.type, mb: Math.round(kb(p.memory) / 1024), cpu: Math.round(p.cpu.percentCPUUsage * 10) / 10 }));
  return { totalMB: procs.reduce((a, p) => a + p.mb, 0), gpuMB: procs.filter((p) => /gpu/i.test(p.type)).reduce((a, p) => a + p.mb, 0), procs, perm: { requests: perm.requests.length } };
});

ipcMain.handle('steam:achievement', (_e, { name, action }) => {
  if (!client) return { ok: false, error: steam.error || 'Steam not initialised' };
  try {
    if (action === 'clear') return { ok: client.achievement.clear(name), action };
    const before = client.achievement.isActivated(name);
    const ok = client.achievement.activate(name);
    return { ok, action: 'activate', alreadyActivated: before, nowActivated: client.achievement.isActivated(name) };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

ipcMain.handle('steam:overlay', (_e, what) => {
  if (!client) return { ok: false, error: steam.error || 'Steam not initialised' };
  try {
    if (what === 'friends') client.overlay.activateDialog('Friends');
    else if (what === 'web') client.overlay.activateToWebPage('https://store.steampowered.com/');
    else return { ok: false, error: `unknown ${what}` };
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

ipcMain.handle('save-json', (_e, name, obj) => { const p = path.join(resultsDir(), name); fs.writeFileSync(p, JSON.stringify(obj, null, 2)); return p; });
ipcMain.handle('save-bin', (_e, name, buf) => { const p = path.join(resultsDir(), name); fs.writeFileSync(p, Buffer.from(buf)); return { path: p, bytes: fs.statSync(p).size }; });
ipcMain.handle('copy', (_e, text) => { clipboard.writeText(String(text)); return true; });
ipcMain.handle('reveal', (_e, p) => { shell.showItemInFolder(p); return true; });
ipcMain.handle('set-config', (_e, patch) => { const next = { ...fileCfg, ...patch }; fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2)); fileCfg = next; return { saved: next, note: 'Close the app and launch it again FROM STEAM for this to apply.' }; });
ipcMain.handle('mac-mic', async () => {
  if (process.platform !== 'darwin') return 'n/a';
  try { return (await systemPreferences.askForMediaAccess('microphone')) ? 'granted' : 'denied'; } catch (e) { return String(e); }
});
ipcMain.handle('latency:run', async (e, opts) => {
  // Keys arrive from the renderer once, live in memory for this call only, go into request headers only. Never logged, saved or returned.
  try {
    return await runLatency({ ...opts, fetchImpl: (u, o) => net.fetch(u, o), onProgress: (m) => { try { e.sender.send('latency:progress', String(m)); } catch { /* window closed */ } } });
  } catch (err) { return { error: String((err && err.message) || err).replace(/(sk-|xi-)[A-Za-z0-9_-]+/g, '$1...') }; }
});
ipcMain.handle('quit', () => { app.exit(0); });

// ---- selftest: runs headless-ish in CI/containers, prints one JSON line, exits
async function selftest() {
  await new Promise((r) => setTimeout(r, Number(cliArg('selftest-ms') || 9000)));
  const ran = {};
  for (const k of (cliArg('selftest-run') || '').split(',').filter(Boolean)) {
    try { const d = await win.webContents.executeJavaScript(`window.__run(${JSON.stringify(k)})`); ran[k] = d[k === 'mic' ? 'mic' : k === 'latency-dummy' ? 'latency' : 'soak']; if (ran[k] && ran[k].series) ran[k] = { ...ran[k], series: `${ran[k].series.length} samples` }; } catch (e) { ran[k] = { error: String(e) }; }
  }
  let stats = null;
  try { stats = await win.webContents.executeJavaScript('window.__spikeStats && window.__spikeStats()'); } catch (e) { stats = { error: String(e) }; }
  let shot = null;
  try { const img = await win.webContents.capturePage(); shot = path.join(resultsDir(), 'selftest.png'); fs.writeFileSync(shot, img.toPNG()); } catch (e) { shot = String(e); }
  console.log('SELFTEST ' + JSON.stringify({ ran, steam, overlay: OVERLAY, quality: QUALITY, legacy: LEGACY, stats, screenshot: shot, perm: { requests: perm.requests.length } }));
  app.exit(0);
}

app.whenReady().then(() => {
  setupPermissions();
  createWindow();
  if (SELFTEST) selftest();
});
app.on('window-all-closed', () => app.quit());

// ---- Steam overlay hook: README says call this at the END of main.js, before the app is ready.
if (OVERLAY !== 'off') {
  try { require('steamworks.js').electronEnableSteamOverlay(OVERLAY === 'noinval'); } catch (e) { steam.overlayError = String((e && e.message) || e); }
}
