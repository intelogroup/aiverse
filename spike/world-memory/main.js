'use strict';
// Spike: process memory of the console world inside Electron while a body walks (tile streaming).
// Serves apps/console/dist locally, opens ?world=city3&walk=1&tiles=1&districtDebug=1, holds Shift+W,
// and every SAMPLE_S seconds logs app.getAppMetrics() (per-process working set / private bytes, KB),
// the renderer's JS heap, and window.__districts.stats() (tiles resident / evicted, GPU geometries / textures).
// Usage: electron . [--minutes=10] [--sample=15] [--dist=<path>] [--size=1280x720] [--out=memory.json] [--software]
const { app, BrowserWindow } = require('electron');
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const argv = process.argv.slice(1);
const arg = (n, d) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const MIN = Number(arg('minutes', 10)), SAMPLE = Number(arg('sample', 15)) * 1000;
const DIST = path.resolve(arg('dist', path.join(__dirname, '../../apps/console/dist')));
const [W, H] = arg('size', '1280x720').split('x').map(Number);
const OUT = path.resolve(arg('out', 'memory.json'));
if (argv.includes('--software')) { app.commandLine.appendSwitch('use-gl', 'angle'); app.commandLine.appendSwitch('use-angle', 'swiftshader'); app.commandLine.appendSwitch('enable-unsafe-swiftshader'); }
app.commandLine.appendSwitch('enable-precise-memory-info');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.ktx2': 'image/ktx2' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]); if (p.endsWith('/')) p += 'index.html';
  let f = path.join(DIST, p); if (!f.startsWith(DIST) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html');
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
});
const mb = (kb) => +(kb / 1024).toFixed(0);
app.whenReady().then(() => server.listen(0, '127.0.0.1', async () => {
  const win = new BrowserWindow({ width: W, height: H, show: true, webPreferences: { contextIsolation: true } });
  win.loadURL(`http://127.0.0.1:${server.address().port}/?world=city3&walk=1&tiles=1&districtDebug=1`);
  const rows = []; const t0 = Date.now();
  const sample = async () => {
    const m = app.getAppMetrics();
    const by = (t) => m.filter((p) => p.type === t);
    const sum = (a, k) => a.reduce((s, p) => s + (p.memory[k] || 0), 0);
    const page = await win.webContents.executeJavaScript(`(()=>{const d=window.__districts; const s=d&&d.stats(); return {heapMB:Math.round(performance.memory.usedJSHeapSize/1048576), x:s&&s.camX, z:s&&s.camZ, tiles:s&&s.loaded.length, loads:s&&s.loads, evictions:s&&s.evictions, failures:s&&s.failures, geometries:s&&s.geometries, textures:s&&s.textures}})()`).catch(() => ({}));
    const row = { tSec: Math.round((Date.now() - t0) / 1000), ...page, totalWorkingSetMB: mb(m.reduce((s, p) => s + p.memory.workingSetSize, 0)), totalPrivateMB: mb(m.reduce((s, p) => s + (p.memory.privateBytes || 0), 0)), rendererMB: mb(sum(by('Tab'), 'workingSetSize')), gpuProcMB: mb(sum(by('GPU'), 'workingSetSize')), mainMB: mb(sum(by('Browser'), 'workingSetSize')) };
    rows.push(row); console.log(JSON.stringify(row)); fs.writeFileSync(OUT, JSON.stringify(rows, null, 1));
  };
  await new Promise((r) => win.webContents.once('did-finish-load', r));
  await new Promise((r) => setTimeout(r, 25000)); await sample();
  win.webContents.focus(); win.webContents.sendInputEvent({ type: 'mouseDown', x: W / 2, y: H / 2, button: 'left', clickCount: 1 }); win.webContents.sendInputEvent({ type: 'mouseUp', x: W / 2, y: H / 2, button: 'left', clickCount: 1 });
  const key = (type, keyCode) => win.webContents.sendInputEvent({ type, keyCode });
  key('keyDown', 'Shift'); key('keyDown', 'W');
  const end = Date.now() + MIN * 60000;
  while (Date.now() < end) { await new Promise((r) => setTimeout(r, SAMPLE)); await sample(); }
  key('keyUp', 'W'); key('keyUp', 'Shift'); await sample();
  console.log('DONE ->', OUT); app.exit(0);
}));
