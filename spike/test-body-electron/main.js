'use strict';
// Spike: command -> body reaction latency INSIDE Electron, with real rendering.
//   sim host (utilityProcess) --frames--> renderer (draws a mesh at the streamed pose) ; commands go the other way.
// --transport=port  : MessageChannelMain port straight between the renderer and the host (main process not in the path)
// --transport=relay : everything relayed through the main process (ipcMain / webContents.send)
const { app, BrowserWindow, utilityProcess, MessageChannelMain, ipcMain } = require('electron');
const path = require('node:path');

const argv = process.argv.slice(1);
const arg = (n, d) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const TICK = Number(arg('tick', 50)), TRANSPORT = arg('transport', 'port'), REPS = Number(arg('reps', 25));
const ASSETS = path.resolve(__dirname, '../../apps/console/public/assets/');
const NAVBIN = path.resolve(__dirname, '../../packages/world-sim/data/world-city3-navmesh.bin');

app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 560, height: 360, show: true, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: false } });
  const child = utilityProcess.fork(path.join(__dirname, 'dist', 'host.mjs'), [], { env: { ...process.env, ASSETS_DIR: ASSETS, NAVMESH_BIN: NAVBIN, TICK_MS: String(TICK) }, stdio: 'inherit' });
  let loaded = false, up = false;
  const start = () => {
    if (!(loaded && up)) return;
    if (TRANSPORT === 'port') {
      const { port1, port2 } = new MessageChannelMain();
      child.postMessage({ type: 'port' }, [port1]);
      win.webContents.postMessage('port', null, [port2]);
    }
    win.webContents.send('config', { tick: TICK, transport: TRANSPORT, reps: REPS });
  };
  child.on('message', (m) => { if (m.type === 'up') { up = true; start(); } else if (TRANSPORT === 'relay' && !win.isDestroyed()) win.webContents.send('msg', m); });
  child.on('exit', (c) => { if (c) { console.log('HOST EXIT', c); app.exit(1); } });
  ipcMain.on('cmd', (_e, m) => child.postMessage(m));            // relay mode only
  ipcMain.on('done', (_e, res) => { console.log('BODYBENCH ' + JSON.stringify(res)); child.postMessage({ type: 'stop' }); setTimeout(() => app.exit(0), 150); });
  win.webContents.on('console-message', (_e, level, message) => { if (level >= 2) console.log(`RENDERER[${level}] ${message}`.slice(0, 300)); });
  win.webContents.on('did-finish-load', () => { loaded = true; start(); });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
});
app.on('window-all-closed', () => app.quit());
