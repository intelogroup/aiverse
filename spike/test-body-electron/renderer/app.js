import * as THREE from 'three';

// Renderer side of the benchmark: draws a mesh at the pose the sim host streams, and times how long after a command the body's reaction
// (a) ARRIVES here and (b) is DRAWN: the first requestAnimationFrame whose render + 1-pixel readback finishes after the frame carrying it.
const S = window.spike;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const p95 = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))]; };
const stat = (a) => (a.length ? { median: med(a), p95: p95(a), min: Math.min(...a), max: Math.max(...a), n: a.length } : null);

// ---- small scene (the aim is the pipeline latency, not GPU load): ground, some boxes, one capsule that follows the streamed pose
const canvas = document.getElementById('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
renderer.setPixelRatio(1); renderer.setSize(480, 270, false);
const gl = renderer.getContext();
const scene = new THREE.Scene(); scene.background = new THREE.Color(0x9fb8cc);
const cam = new THREE.PerspectiveCamera(60, 480 / 270, 0.5, 500);
scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.2));
const ground = new THREE.Mesh(new THREE.PlaneGeometry(600, 600), new THREE.MeshStandardMaterial({ color: 0x59636b })); ground.rotation.x = -Math.PI / 2; scene.add(ground);
for (let i = 0; i < 200; i++) { const m = new THREE.Mesh(new THREE.BoxGeometry(4 + (i % 5), 6 + (i % 17), 4 + (i % 7)), new THREE.MeshStandardMaterial({ color: 0x7a8fa3 })); m.position.set(((i * 37) % 300) - 150, 5, ((i * 91) % 300) - 150); scene.add(m); }
const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.4, 1.1, 4, 8), new THREE.MeshStandardMaterial({ color: 0xe8a33d })); scene.add(body);
const px = new Uint8Array(4);

// ---- frame state + render loop
let latest = null, appliedSeq = -1, pending = null;
const rafPeriods = [], renderCost = [];
let lastRaf = performance.now();
function loop(now) {
  requestAnimationFrame(loop);
  rafPeriods.push(now - lastRaf); lastRaf = now; if (rafPeriods.length > 600) rafPeriods.shift();
  const t = performance.now();
  if (latest && latest.b) { const b = latest.b; body.position.set(b[1] / 100, b[2] / 100 + 1, b[3] / 100); body.rotation.y = -b[4] / 1000; cam.position.set(body.position.x + 6, 6, body.position.z + 9); cam.lookAt(body.position); appliedSeq = latest.seq; }
  renderer.render(scene, cam);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);       // forces the GPU to finish this frame before we stamp the time
  const done = performance.now(); renderCost.push(done - t); if (renderCost.length > 600) renderCost.shift();
  if (pending && pending.arrive !== null && pending.rendered === null && appliedSeq >= pending.seq) { pending.rendered = done; pending.resolve(pending); }
}
requestAnimationFrame(loop);

// ---- transport
let send = null, actsSent = 0, k = 0;
const waiters = new Map();
function onMsg(m) {
  const now = performance.now();
  if (m.type === 'frame') {
    latest = m;
    if (pending && pending.arrive === null && m.acts >= actsSent && pending.pred(m)) { pending.arrive = now; pending.seq = m.seq; }
  } else if (m.k !== undefined && waiters.has(m.k)) { const w = waiters.get(m.k); waiters.delete(m.k); w(now, m); }
}
const call = (msg) => new Promise((resolve) => { const key = ++k; waiters.set(key, resolve); send({ ...msg, k: key }); });
const cfgP = new Promise((r) => S.onConfig(r));
const portP = new Promise((r) => window.addEventListener('message', (e) => { if (e.data === 'spike-port') r(e.ports[0]); }));

async function waitReaction(t0, pred, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const to = setTimeout(() => { pending = null; resolve(null); }, timeoutMs);
    pending = { pred, arrive: null, rendered: null, seq: -1, resolve: (p) => { clearTimeout(to); pending = null; resolve({ arrive: p.arrive - t0, rendered: p.rendered - t0 }); } };
    // the latest frame may already satisfy it only if the command has been applied; onMsg handles future frames
  });
}

async function main() {
  const cfg = await cfgP;
  if (cfg.transport === 'port') {
    const port = await portP; port.onmessage = (e) => onMsg(e.data); send = (m) => port.postMessage(m);
    await new Promise((r) => { const h = port.onmessage; port.onmessage = (e) => { if (e.data.type === 'port-ready') { port.onmessage = h; r(); } else h(e); }; send({ type: 'ping', k: 0 }); });
  } else { S.onMsg(onMsg); send = S.send; }
  while (!latest) await sleep(20);
  await sleep(500);

  const T = cfg.tick, res = { transport: cfg.transport, tickMs: T };
  const rtt = []; for (let i = 0; i < 40; i++) { const t = performance.now(); await call({ type: 'ping' }); rtt.push(performance.now() - t); await sleep(7); }
  res.rendererHostRttMedian = med(rtt);

  const fresh = async () => { await call({ type: 'new' }); await sleep(T * 4); };
  const cmd = async (action) => { actsSent++; const t0 = performance.now(); const ack = call({ type: 'act', action }); return { t0, ack: ack.then((now) => now - t0) }; };
  const cases = {
    go_to_first_speed: { action: { type: 'go_to', place: 'stall-3' }, pred: () => (m) => m.b && m.b[5] > 10 },
    go_to_first_move_2cm: { action: { type: 'go_to', place: 'stall-3' }, pred: (b0) => (m) => m.b && Math.hypot(m.b[1] - b0[1], m.b[3] - b0[3]) > 2 },
    run_to_first_move_2cm: { action: { type: 'run_to', place: 'stall-12' }, pred: (b0) => (m) => m.b && Math.hypot(m.b[1] - b0[1], m.b[3] - b0[3]) > 2 },
    face_turn_50mrad: { action: { type: 'face', headingDeg: 135 }, pred: (b0) => (m) => m.b && Math.abs(m.b[4] - b0[4]) > 50 },
    gesture_clip_visible: { action: { type: 'play', clip: 'Waving', seconds: 2 }, pred: () => (m) => m.b && m.b[7] != null },
  };
  const acks = [];
  for (const [name, c] of Object.entries(cases)) {
    const arr = [], ren = [], gap = []; let failed = 0;
    for (let i = 0; i < cfg.reps; i++) {
      await fresh(); const b0 = latest.b;
      await sleep(Math.random() * T);                                  // random phase inside the tick cycle
      const { t0, ack } = await cmd(c.action);
      const r = await waitReaction(t0, c.pred(b0));
      acks.push(await ack);
      if (r) { arr.push(r.arrive); ren.push(r.rendered); gap.push(r.rendered - r.arrive); } else failed++;
      await sleep(30);
    }
    res[name] = { arrives: stat(arr), rendered: stat(ren), arriveToRendered: stat(gap), failed };
  }
  { const arr = [], ren = []; // stop: get the body running, then stop it and time speed -> ~0
    for (let i = 0; i < cfg.reps; i++) {
      await fresh(); await cmd({ type: 'run_to', place: 'stall-12' });
      const run = await waitReaction(performance.now(), (m) => m.b && m.b[5] > 200, 8000); if (!run) continue;
      await sleep(300 + Math.random() * T);
      const { t0 } = await cmd({ type: 'stop' });
      const r = await waitReaction(t0, (m) => m.b && m.b[5] < 5, 4000); if (r) { arr.push(r.arrive); ren.push(r.rendered); }
    }
    res.stop_to_halt = { arrives: stat(arr), rendered: stat(ren) };
  }
  res.actAckMedian = med(acks);
  res.rafPeriod = { median: med(rafPeriods), p95: p95(rafPeriods) }; res.renderCostMs = { median: med(renderCost), p95: p95(renderCost) };
  res.webgl = (() => { const d = gl.getExtension('WEBGL_debug_renderer_info'); return d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : 'n/a'; })();
  S.done(res);
}
main().catch((e) => S.done({ error: String((e && e.stack) || e) }));
