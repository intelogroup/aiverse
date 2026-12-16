import * as THREE from 'three';

const S = window.spike;
const $ = (id) => document.getElementById(id);
const qs = new URLSearchParams(location.search);
const SOAK_S = Number(qs.get('soak') || 600);
const SELFTEST = qs.get('selftest') === '1';

const PRESETS = {
  low:  { boxes: 4000,  bodies: 100, shadow: 1024, pr: 1,   aa: false },
  med:  { boxes: 20000, bodies: 300, shadow: 2048, pr: 1.5, aa: true },
  high: { boxes: 60000, bodies: 600, shadow: 4096, pr: 2,   aa: true },
};

// ---------------------------------------------------------------- frame statistics (shared by HUD, test 3 stalls, test 6 soak)
const frames = { dts: [], secFps: [], stalls: { gt100: 0, gt250: 0, gt1000: 0, last: [] }, total: 0, t0: performance.now() };
let secStart = performance.now(), secFrames = 0, lastT = performance.now();
const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const med = (a) => pct(a, 0.5);
function onFrame(now) {
  const dt = now - lastT; lastT = now; frames.total++;
  frames.dts.push(dt); if (frames.dts.length > 600) frames.dts.shift();
  if (dt > 100) { frames.stalls.gt100++; if (dt > 250) frames.stalls.gt250++; if (dt > 1000) frames.stalls.gt1000++; frames.stalls.last.push({ atS: Math.round((now - frames.t0) / 100) / 10, ms: Math.round(dt) }); if (frames.stalls.last.length > 30) frames.stalls.last.shift(); }
  secFrames++;
  if (now - secStart >= 1000) { frames.secFps.push(secFrames * 1000 / (now - secStart)); if (frames.secFps.length > 3600) frames.secFps.shift(); secFrames = 0; secStart = now; }
}
window.__run = async (kind) => { if (kind === 'latency-dummy') { /* selftest: exercise the error path with no real keys */ document.getElementById('k-openai').value = 'sk-dummy'; document.getElementById('k-runs').value = '2'; await runLatencyTest(); } if (kind === 'mic') await micTest(); if (kind === 'soak') await startSoak(); return data; };
window.__spikeStats = () => ({ sceneError: window.__sceneError || null, frames: frames.total, fpsMedian: med(frames.secFps), fpsP5: pct(frames.secFps, 0.05), frameMsP95: pct(frames.dts, 0.95), stalls: frames.stalls, renderer: window.__rendererInfo || null });

// ---------------------------------------------------------------- 3D scene: a synthetic "city" to load the GPU like the real world would
function startScene(Q) {
  const canvas = $('c');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: Q.aa });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, Q.pr));
  renderer.shadowMap.enabled = true;
  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  window.__rendererInfo = { renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER), vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR), webgl2: renderer.capabilities.isWebGL2, pixelRatio: renderer.getPixelRatio() };

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x9fb8cc); scene.fog = new THREE.Fog(0x9fb8cc, 250, 1100);
  const cam = new THREE.PerspectiveCamera(60, 1, 0.5, 1500);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 0.9));
  const sun = new THREE.DirectionalLight(0xfff2dd, 2.2);
  sun.position.set(300, 500, 200); sun.castShadow = true; sun.shadow.mapSize.set(Q.shadow, Q.shadow);
  Object.assign(sun.shadow.camera, { left: -450, right: 450, top: 450, bottom: -450, near: 10, far: 1400 });
  scene.add(sun);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(3000, 3000), new THREE.MeshStandardMaterial({ color: 0x59636b, roughness: 0.95 }));
  ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; scene.add(ground);

  // buildings: one instanced mesh
  const rnd = (() => { let s = 12345; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; })();
  const bm = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ roughness: 0.8, metalness: 0.05 }), Q.boxes);
  bm.castShadow = true; bm.receiveShadow = true;
  const m4 = new THREE.Matrix4(), col = new THREE.Color();
  for (let i = 0; i < Q.boxes; i++) {
    const w = 5 + rnd() * 14, d = 5 + rnd() * 14, h = 4 + Math.pow(rnd(), 2.2) * 90;
    let bx = (rnd() - 0.5) * 1100, bz = (rnd() - 0.5) * 1100;
    if (Math.abs(bx) < 45 && Math.abs(bz) < 45) bx += 90;   // keep the middle clear for the spinner
    m4.compose(new THREE.Vector3(bx, h / 2, bz), new THREE.Quaternion(), new THREE.Vector3(w, h, d));
    bm.setMatrixAt(i, m4); bm.setColorAt(i, col.setHSL(0.55 + rnd() * 0.12, 0.12 + rnd() * 0.2, 0.35 + rnd() * 0.35));
  }
  scene.add(bm);

  // bodies: animated every frame on the CPU (like agent poses streaming in)
  const bodies = new THREE.InstancedMesh(new THREE.CapsuleGeometry(0.4, 1.1, 4, 8), new THREE.MeshStandardMaterial({ color: 0xe8a33d }), Q.bodies);
  bodies.castShadow = true; scene.add(bodies);
  const bs = Array.from({ length: Q.bodies }, () => ({ x: (rnd() - 0.5) * 400, z: (rnd() - 0.5) * 400, h: rnd() * 6.28, v: 1 + rnd() * 3 }));

  // obvious "is it live?" marker for the overlay tests: a big spinner in front of the camera path
  const spinner = new THREE.Mesh(new THREE.TorusKnotGeometry(6, 1.6, 120, 16), new THREE.MeshStandardMaterial({ color: 0xff4d6d, roughness: 0.3 }));
  spinner.position.set(0, 30, 0); spinner.castShadow = true; scene.add(spinner);

  const resize = () => { const w = canvas.clientWidth, h = canvas.clientHeight; renderer.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); };
  new ResizeObserver(resize).observe(canvas); resize();

  const q = new THREE.Quaternion(), e = new THREE.Euler(), one = new THREE.Vector3(1, 1, 1), pos = new THREE.Vector3();
  let last = performance.now();
  function loop(now) {
    requestAnimationFrame(loop);
    const dt = Math.min((now - last) / 1000, 0.1); last = now; onFrame(now);
    const t = now / 1000;
    for (let i = 0; i < bs.length; i++) {
      const b = bs[i]; b.h += (Math.sin(t * 0.3 + i) * 0.5) * dt; b.x += Math.cos(b.h) * b.v * dt; b.z += Math.sin(b.h) * b.v * dt;
      if (Math.abs(b.x) > 220) b.h += Math.PI; if (Math.abs(b.z) > 220) b.h += Math.PI;
      e.set(0, -b.h, 0); q.setFromEuler(e); pos.set(b.x, 1.1, b.z); m4.compose(pos, q, one); bodies.setMatrixAt(i, m4);
    }
    bodies.instanceMatrix.needsUpdate = true;
    spinner.rotation.x = t * 0.9; spinner.rotation.y = t * 1.3;
    const a = t * 0.12; cam.position.set(Math.cos(a) * 240, 130 + Math.sin(t * 0.4) * 20, Math.sin(a) * 240); cam.lookAt(0, 25, 0);
    renderer.render(scene, cam);
  }
  requestAnimationFrame(loop);
}

// ---------------------------------------------------------------- checklist
const TESTS = [
  { id: 1, title: 'Launch from Steam as a non-Steam game', how: 'Steam > Add a Non-Steam Game > this exe. Start it FROM the Steam library. Pass if Steam shows you "In-Game" / "Spacewar" (look at your own status in the Friends list) and the Steam row below says init OK.', auto: 'steam' },
  { id: 2, title: 'Shift+Tab during the 3D scene', how: 'Press Shift+Tab while the scene runs. Pass if the overlay draws OVER the live, still-spinning scene. Try the buttons below too (API-triggered overlay).', auto: 'overlay' },
  { id: 3, title: 'Open/close the overlay repeatedly', how: 'Open and close it 10 times quickly. Pass if no flicker, freeze or crash. Stall counter below counts frames >100/250/1000 ms; flicker you must judge by eye.', auto: 'stalls' },
  { id: 4, title: "Valve's report-content button", how: 'In the overlay, look for the report-content (flag) control in the overlay toolbar. Note exactly where, or that it is missing.' },
  { id: 5, title: 'Grant an achievement', how: 'Press the button. Pass if a Steam toast appears (and result says ok). Clear it to retest.', auto: 'achievement' },
  { id: 6, title: `Soak ${Math.round(SOAK_S / 60)} min on your GPU`, how: 'Run on the weakest GPU you have (laptop iGPU ideally). Do not touch the PC. Pass if p5 fps >= 30 and memory does not keep growing.', auto: 'soak' },
  { id: 7, title: 'Microphone: getUserMedia + permission handler, record 5 s', how: 'Press the button and speak for 5 s. Pass if audio is captured (non-silent) and the permission prompt does not loop.', auto: 'mic' },
  { id: 9, title: 'Extra: talk-back latency on YOUR network (LLM + ElevenLabs)', how: 'Optional. Paste your own OpenAI and/or ElevenLabs key (kept in memory only: never saved, logged or exported; closing the app forgets them). It times speech-end to first audio: your ASR time (default 70 ms, from the Phonon test) + LLM first sentence + ElevenLabs first audio, and the same when TTS starts at the first clause. Cost: a few cents.', auto: 'latency' },
  { id: 8, title: 'Windows, Steam Deck, macOS', how: 'Run this on each platform you have and export results from each. Windows must pass; record the rest. Platform info is captured automatically.', auto: 'platform' },
];
const state = (() => { try { return JSON.parse(localStorage.getItem('spike-state') || '{}'); } catch { return {}; } })();
const data = { achievement: null, soak: null, mic: null, latency: null, overlayCalls: [] };
const save = () => { try { localStorage.setItem('spike-state', JSON.stringify(state)); } catch { /* ignore */ } };
let ENV = null;

function setOut(id, text) { const el = $(id); el.hidden = false; el.textContent = text; }
function addTools(row, items) { const d = document.createElement('div'); d.className = 'tools'; for (const [label, fn, cls] of items) { const b = document.createElement('button'); b.textContent = label; if (cls) b.className = cls; b.onclick = fn; d.appendChild(b); } row.appendChild(d); }

function buildRows() {
  const host = $('rows'); host.innerHTML = '';
  for (const t of TESTS) {
    const row = document.createElement('div'); row.className = 'row'; row.id = `row-${t.id}`;
    const head = document.createElement('div'); head.className = 'tools';
    head.innerHTML = `<h3>${t.id}. ${t.title}</h3>`;
    const sel = document.createElement('select'); sel.className = 'status';
    for (const o of ['pending', 'PASS', 'FAIL', 'N/A']) { const op = document.createElement('option'); op.textContent = o; sel.appendChild(op); }
    sel.value = (state[t.id] && state[t.id].status) || 'pending';
    sel.onchange = () => { state[t.id] = { ...(state[t.id] || {}), status: sel.value }; row.className = 'row ' + ({ PASS: 'pass', FAIL: 'fail', 'N/A': 'na' }[sel.value] || ''); save(); };
    row.className = 'row ' + ({ PASS: 'pass', FAIL: 'fail', 'N/A': 'na' }[sel.value] || '');
    head.appendChild(sel); row.appendChild(head);
    const p = document.createElement('p'); p.textContent = t.how; row.appendChild(p);
    const out = document.createElement('pre'); out.id = `out-${t.id}`; out.hidden = true;
    if (t.auto === 'steam') { /* shown by renderEnv */ }
    if (t.auto === 'overlay') addTools(row, [['Open Friends (API)', async () => log(2, await S.overlay('friends'))], ['Open store page (API)', async () => log(2, await S.overlay('web'))]]);
    if (t.auto === 'achievement') addTools(row, [['Grant ACH_WIN_ONE_GAME', async () => { data.achievement = await S.achievement('ACH_WIN_ONE_GAME', 'activate'); log(5, data.achievement); }, 'primary'], ['Clear it (to retest)', async () => { log(5, await S.achievement('ACH_WIN_ONE_GAME', 'clear')); }]]);
    if (t.auto === 'soak') addTools(row, [[`Start ${Math.round(SOAK_S / 60)}-min soak`, startSoak, 'primary'], ['Stop', () => { soakStop = true; }]]);
    if (t.auto === 'mic') addTools(row, [['Record 5 s', micTest, 'primary']]);
    if (t.auto === 'latency') {
      const box = document.createElement('div'); box.className = 'tools';
      box.innerHTML = '<input type="password" id="k-openai" placeholder="OpenAI key (sk-...)" autocomplete="off"><input type="password" id="k-eleven" placeholder="ElevenLabs key" autocomplete="off"><input type="text" id="k-models" value="gpt-5.4-mini,gpt-6-luna,gpt-4o-mini" title="comma separated OpenAI models"><input type="text" id="k-voice" value="CwhRBWXzGAHq8TQ4Fs17" title="ElevenLabs voice id"><label>runs <input type="text" id="k-runs" value="6" style="width:40px"></label><label>your ASR ms <input type="text" id="k-asr" value="70" style="width:46px"></label>';
      row.appendChild(box);
      addTools(row, [['Run latency test', runLatencyTest, 'primary']]);
    }
    row.appendChild(out);
    const note = document.createElement('input'); note.type = 'text'; note.placeholder = 'notes (what you saw)'; note.value = (state[t.id] && state[t.id].note) || '';
    note.oninput = () => { state[t.id] = { ...(state[t.id] || {}), note: note.value }; save(); };
    row.appendChild(note);
    host.appendChild(row);
  }
}
function log(id, obj) { const el = $(`out-${id}`); el.hidden = false; el.textContent = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2); }

function renderEnv() {
  const e = ENV; const g = (e.gpu && e.gpu.gpuDevice || []).map((d) => `${d.vendorId}:${d.deviceId}${d.active ? '*' : ''} ${d.driverVersion || ''}`).join(', ');
  $('ver').textContent = `v${e.app} · Electron ${e.electron}`;
  $('env').innerHTML = `<pre>${e.platform}/${e.arch} ${e.osRelease}${e.isDeck ? '  [STEAM DECK]' : ''}\n${e.cpu} · ${e.cores} cores · ${e.ramGB} GB\nGPU (Electron): ${g || 'n/a'}\nWebGL: ${window.__rendererInfo ? window.__rendererInfo.renderer : '?'}\nSteam: ${e.steam.ok ? `OK as "${e.steam.name}" (app ${e.steam.appId})` : `NOT INITIALISED: ${e.steam.error}`}\nSteam env: ${JSON.stringify(e.steamEnv)}\nsettings: overlay=${e.settings.overlay} quality=${e.settings.quality} legacy=${e.settings.legacy}</pre>`;
  const out1 = $('out-1'); out1.hidden = false; out1.className = e.steam.ok ? 'ok' : 'bad'; out1.textContent = e.steam.ok ? `Steam init OK: "${e.steam.name}" steamId ${e.steam.steamId}. Now check Steam shows you In-Game.` : `Steam init failed: ${e.steam.error}\n(Is Steam running and are you logged in?)`;
  $('s-overlay').value = e.settings.overlay; $('s-quality').value = e.settings.quality; $('s-legacy').checked = e.settings.legacy;
}

// test 3 live stall counter
setInterval(() => { const s = frames.stalls; if (!$('out-3')) return; const el = $('out-3'); el.hidden = false; el.textContent = `frames ${frames.total} · stalls >100ms: ${s.gt100} · >250ms: ${s.gt250} · >1000ms: ${s.gt1000}\nrecent: ${s.last.slice(-6).map((x) => `${x.ms}ms@${x.atS}s`).join('  ') || 'none'}`; }, 1000);

// ---------------------------------------------------------------- test 6: soak
let soakStop = false, soakRunning = false;
async function startSoak() {
  if (soakRunning) return; soakRunning = true; soakStop = false;
  const t0 = performance.now(), series = [], fpsAtStart = frames.secFps.length;
  const rec = async () => {
    const s = await S.sample();
    const secs = frames.secFps.slice(-5);
    series.push({ tS: Math.round((performance.now() - t0) / 1000), fps: secs.length ? secs.reduce((a, b) => a + b, 0) / secs.length : null, frameMsP95: pct(frames.dts, 0.95), totalMB: s.totalMB, gpuProcMB: s.gpuMB, jsHeapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null });
    return series[series.length - 1];
  };
  await rec();
  const out = `out-6`;
  while (!soakStop && (performance.now() - t0) / 1000 < SOAK_S) {
    await new Promise((r) => setTimeout(r, 5000));
    const p = await rec();
    log(6, `running ${p.tS}/${SOAK_S}s · fps ${p.fps && p.fps.toFixed(1)} · p95 ${p.frameMsP95 && p.frameMsP95.toFixed(1)} ms · memory ${p.totalMB} MB (gpu proc ${p.gpuProcMB} MB) · js heap ${p.jsHeapMB} MB`);
  }
  soakRunning = false;
  const fps = frames.secFps.slice(fpsAtStart);
  const early = series.filter((x) => x.tS >= 60 && x.tS <= 180).map((x) => x.totalMB), late = series.slice(-24).map((x) => x.totalMB);
  const growthMB = early.length && late.length ? Math.round(med(late) - med(early)) : null;
  const growthPct = growthMB !== null && med(early) ? Math.round(growthMB / med(early) * 1000) / 10 : null;
  const completed = (performance.now() - t0) / 1000 >= SOAK_S - 6;
  const verdict = !completed ? 'INCOMPLETE (stopped early)' : (pct(fps, 0.05) >= 30 && (growthMB === null || growthMB <= Math.max(50, (med(early) || 0) * 0.1))) ? 'PASS (auto)' : 'FAIL (auto)';
  data.soak = { seconds: Math.round((performance.now() - t0) / 1000), fpsMedian: med(fps), fpsP5: pct(fps, 0.05), fpsMin: fps.length ? Math.min(...fps) : null, frameMsP95: pct(frames.dts, 0.95), memEarlyMedianMB: med(early), memLateMedianMB: med(late), memGrowthMB: growthMB, memGrowthPct: growthPct, stalls: { ...frames.stalls, last: undefined }, verdict, series };
  log(6, { ...data.soak, series: `${series.length} samples (in exported JSON)` });
  if (verdict.startsWith('PASS')) { state[6] = { ...(state[6] || {}), status: 'PASS' }; } else if (verdict.startsWith('FAIL')) { state[6] = { ...(state[6] || {}), status: 'FAIL' }; } save(); buildRows(); log(6, { ...data.soak, series: `${series.length} samples (in exported JSON)` });
}

// ---------------------------------------------------------------- test 7: microphone
async function micTest() {
  const res = { startedAt: new Date().toISOString() };
  try {
    res.macPermission = await S.macMic();
    const before = (await S.sample()).perm.requests;
    const t0 = performance.now();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    res.getUserMediaMs = Math.round(performance.now() - t0);
    const track = stream.getAudioTracks()[0]; res.track = { label: track.label, sampleRate: track.getSettings().sampleRate, channels: track.getSettings().channelCount };
    res.audioInputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput').length;
    const ctx = new AudioContext(), src = ctx.createMediaStreamSource(stream), an = ctx.createAnalyser(); an.fftSize = 2048; src.connect(an);
    const buf = new Float32Array(an.fftSize), rms = [];
    const iv = setInterval(() => { an.getFloatTimeDomainData(buf); let s = 0; for (const v of buf) s += v * v; rms.push(Math.sqrt(s / buf.length)); }, 50);
    const chunks = [], mr = new MediaRecorder(stream); mr.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise((r) => { mr.onstop = r; });
    log(7, 'recording 5 s — speak now…'); mr.start();
    await new Promise((r) => setTimeout(r, 5000)); mr.stop(); await done; clearInterval(iv);
    stream.getTracks().forEach((t) => t.stop()); await ctx.close();
    const blob = new Blob(chunks, { type: mr.mimeType }); const saved = await S.saveBin('mic-test.webm', await blob.arrayBuffer());
    res.recorded = { mime: mr.mimeType, bytes: blob.size, file: saved.path };
    res.level = { peakRms: Math.max(...rms), meanRms: rms.reduce((a, b) => a + b, 0) / rms.length, samples: rms.length };
    res.permissionRequestsDuringTest = (await S.sample()).perm.requests - before;
    res.verdictAuto = res.recorded.bytes > 1000 && res.level.peakRms > 0.01 && res.permissionRequestsDuringTest <= 2 ? 'PASS (auto): audio captured, no prompt loop' : 'CHECK: silent audio, tiny file or repeated permission requests';
  } catch (e) { res.error = `${e.name}: ${e.message}`; res.verdictAuto = 'FAIL (auto): ' + res.error; }
  data.mic = res; log(7, res);
  if (res.verdictAuto.startsWith('PASS')) { state[7] = { ...(state[7] || {}), status: 'PASS' }; save(); buildRows(); log(7, res); }
}

// ---------------------------------------------------------------- extra: talk-back latency
async function runLatencyTest() {
  const v = (id) => document.getElementById(id).value.trim();
  const openaiKey = v('k-openai'), elevenKey = v('k-eleven');
  if (!openaiKey && !elevenKey) { log(9, 'Paste at least one key (ElevenLabs alone measures TTS only).'); return; }
  S.onLatencyProgress((m) => log(9, m));
  log(9, 'starting…');
  const r = await S.latency({ openaiKey: openaiKey || undefined, elevenKey: elevenKey || undefined, models: v('k-models').split(',').map((x) => x.trim()).filter(Boolean), voiceId: v('k-voice') || undefined, runs: Math.max(2, Math.min(15, Number(v('k-runs')) || 6)), asrMs: Number(v('k-asr')) || 70 });
  data.latency = r;
  if (r.error) { log(9, `error: ${r.error}`); return; }
  const f = (x) => (x === null || x === undefined ? '-' : Math.round(x) + ' ms');
  const lines = [];
  if (r.elevenOnly) lines.push(r.elevenOnly.error ? `ElevenLabs: ${r.elevenOnly.error}` : `ElevenLabs first audio: median ${f(r.elevenOnly.firstAudioMedianMs)} (min ${f(r.elevenOnly.minMs)}, max ${f(r.elevenOnly.maxMs)})`);
  for (const m of r.models) lines.push(m.error ? `${m.model}: ERROR ${m.error}` : `${m.model}${m.reasoningEffort ? ' [effort ' + m.reasoningEffort + ']' : ''}: LLM first token ${f(m.ttftMs)}, first sentence ${f(m.sentenceMs)} | TTS ${f(m.ttsSentenceMs)} | speech->audio ${f(m.speechToAudioSentenceMs)} (first-clause variant ${f(m.speechToAudioClauseMs)})`);
  log(9, lines.join('\n') || 'no results');
}

// ---------------------------------------------------------------- export
function buildResults() {
  return { generatedAt: new Date().toISOString(), env: ENV, webgl: window.__rendererInfo, tests: TESTS.map((t) => ({ id: t.id, title: t.title, status: (state[t.id] && state[t.id].status) || 'pending', note: (state[t.id] && state[t.id].note) || '' })), data, stalls: window.__spikeStats().stalls, fpsSession: { median: med(frames.secFps), p5: pct(frames.secFps, 0.05) } };
}
async function exportResults() {
  const r = buildResults(); const name = `spike-results-${ENV.platform}-${ENV.arch}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const p = await S.saveJson(name, r); window.__lastResultPath = p; setOut('export-out', `saved: ${p}\n\n` + JSON.stringify({ ...r, data: { ...r.data, soak: r.data.soak ? { ...r.data.soak, series: `${r.data.soak.series.length} samples` } : null } }, null, 2)); return r;
}

// ---------------------------------------------------------------- hud + boot
async function main() {
  ENV = await S.getEnv();
  const Q = PRESETS[ENV.settings.quality] || PRESETS.med;
  window.__sceneError = null;
  try { startScene(Q); } catch (e) { window.__sceneError = String((e && e.message) || e); }   // the panel and Steam tests must still work without WebGL
  buildRows(); renderEnv();
  if (window.__sceneError) { const b = document.createElement('div'); b.className = 'row fail'; b.textContent = `3D scene failed: ${window.__sceneError}. Tests 2, 3 and 6 need WebGL; check your GPU driver. Steam, achievement and mic tests still work.`; $('env').appendChild(b); }
  $('s-save').onclick = async () => setOut('s-out', JSON.stringify(await S.setConfig({ overlay: $('s-overlay').value, quality: $('s-quality').value, legacy: $('s-legacy').checked }), null, 2));
  $('export').onclick = exportResults;
  $('copy').onclick = async () => { const r = await exportResults(); await S.copy(JSON.stringify(r, null, 2)); };
  $('reveal').onclick = async () => { if (!window.__lastResultPath) await exportResults(); S.reveal(window.__lastResultPath); };
  window.addEventListener('keydown', (e) => { if (e.key === 'F10') $('panel').style.display = $('panel').style.display === 'none' ? '' : 'none'; if (e.key === 'F11') { e.preventDefault(); document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen(); } });
  setInterval(async () => {
    const s = await S.sample(); const heap = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : '?';
    $('hud').textContent = `fps ${(frames.secFps[frames.secFps.length - 1] || 0).toFixed(0).padStart(3)}   p95 ${(pct(frames.dts, 0.95) || 0).toFixed(1)} ms   stalls>100ms ${frames.stalls.gt100}\nmem ${s.totalMB} MB (gpu proc ${s.gpuMB})   js heap ${heap} MB\n${ENV.settings.quality} · overlay:${ENV.settings.overlay}${ENV.settings.legacy ? ' · legacy' : ''}\nsteam: ${ENV.steam.ok ? ENV.steam.name : 'OFF'}`;
  }, 500);
}
main();
