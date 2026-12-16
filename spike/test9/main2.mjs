// Driver ("renderer side"): for each tick rate, times how long after a command the body visibly reacts in the frame stream.
import { fork } from "node:child_process";
const assets = new URL("../../apps/console/public/assets/", import.meta.url).pathname;
const navbin = new URL("../../packages/world-sim/data/world-city3-navmesh.bin", import.meta.url).pathname;
const REPS = Number(process.env.REPS || 15);
const rates = (process.env.RATES || "50,33,16").split(",").map(Number);
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const p95 = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runRate(tickMs) {
  const child = fork(new URL("./dist/host2.mjs", import.meta.url).pathname, { env: { ...process.env, ASSETS_DIR: assets, NAVMESH_BIN: navbin, TICK_MS: String(tickMs) } });
  let frame = null, frames = 0, waiters = [], accepted = new Map(), pongs = new Map(), tickCost = [];
  child.on("message", (m) => {
    const now = performance.now();
    if (m.type === "frame") { frame = m; frames++; tickCost.push(m.tickMs); if (tickCost.length > 400) tickCost.shift(); for (const w of [...waiters]) w(m, now); }
    else if (m.type === "accepted") accepted.set(m.k, { now, m });
    else if (m.type === "pong") pongs.get(m.k)?.(now);
  });
  const once = (type) => new Promise((r) => { const h = (m) => { if (m.type === type) { child.off("message", h); r(m); } }; child.on("message", h); });
  await once("up");
  const waitFor = (pred, timeoutMs = 6000) => new Promise((resolve) => {
    const to = setTimeout(() => { waiters = waiters.filter((x) => x !== w); resolve(null); }, timeoutMs);
    const w = (m, now) => { if (m.acts >= actsSent && pred(m)) { clearTimeout(to); waiters = waiters.filter((x) => x !== w); resolve({ m, now }); } };
    waiters.push(w); if (frame) w(frame, performance.now());
  });
  const fresh = async () => { child.send({ type: "new" }); await once("ready"); await sleep(tickMs * 4); };
  let k = 0, actsSent = 0; const cmd = (action) => { actsSent++; const key = ++k; const t0 = performance.now(); child.send({ type: "act", k: key, action }); return { key, t0 }; };

  // baseline: pure IPC round trip with no sim work
  const rtt = []; for (let i = 0; i < 40; i++) { const key = ++k; const t = performance.now(); const p = new Promise((r) => pongs.set(key, r)); child.send({ type: "ping", k: key }); rtt.push((await p) - t); await sleep(7); }
  const res = { tickMs, ipcRttMedian: med(rtt) };

  const cases = {
    go_to_first_speed: { action: { type: "go_to", place: "stall-3" }, hit: (b0) => (m) => m.b && m.b[5] > 10 },
    go_to_first_move_2cm: { action: { type: "go_to", place: "stall-3" }, hit: (b0) => (m) => m.b && Math.hypot(m.b[1] - b0[1], m.b[3] - b0[3]) > 2 },
    run_to_first_move_2cm: { action: { type: "run_to", place: "stall-12" }, hit: (b0) => (m) => m.b && Math.hypot(m.b[1] - b0[1], m.b[3] - b0[3]) > 2 },
    gesture_clip_visible: { action: { type: "play", clip: "Waving", seconds: 2 }, hit: () => (m) => m.b && m.b[7] != null },
    face_turn_50mrad: { action: { type: "face", headingDeg: 135 }, hit: (b0) => (m) => m.b && Math.abs(m.b[4] - b0[4]) > 50 },
    say_event_visible: { action: { type: "say", text: "hello there" }, hit: () => { const base = frame.says; return (m) => m.says > base; } },
  };
  const accAll = [];
  for (const [name, c] of Object.entries(cases)) {
    const lat = [], fails = [];
    for (let i = 0; i < REPS; i++) {
      await fresh(); const b0 = frame.b;
      await sleep(Math.random() * tickMs);   // random phase within the tick cycle
      const pred = c.hit(b0); const { key, t0 } = cmd(c.action);
      const r = await waitFor(pred);
      const a = accepted.get(key); if (a) accAll.push(a.now - t0);
      if (r) lat.push(r.now - t0); else fails.push(a?.m?.outcome ?? a?.m?.state ?? "no reaction");
      await sleep(30);
    }
    res[name] = lat.length ? { median: med(lat), p95: p95(lat), min: Math.min(...lat), max: Math.max(...lat), n: lat.length, failed: fails.length ? [...new Set(fails.map((f) => JSON.stringify(f)))].slice(0, 2) : 0 } : { failed: [...new Set(fails.map((f) => JSON.stringify(f)))].slice(0, 3) };
  }
  // stop latency: get running, then stop, time to speed < 5 cm/s
  { const lat = [];
    for (let i = 0; i < REPS; i++) {
      await fresh(); cmd({ type: "run_to", place: "stall-12" });
      const run = await waitFor((m) => m.b && m.b[5] > 200, 8000); if (!run) continue;
      await sleep(300 + Math.random() * tickMs);
      const { t0 } = cmd({ type: "stop" });
      const r = await waitFor((m) => m.b && m.b[5] < 5, 4000); if (r) lat.push(r.now - t0);
    }
    res.stop_to_halt = lat.length ? { median: med(lat), p95: p95(lat), min: Math.min(...lat), max: Math.max(...lat), n: lat.length } : { failed: "never halted" };
  }
  res.actCallIpcMedian = accAll.length ? med(accAll) : null;
  const per = await new Promise((r) => { const h = (m) => { if (m.type === "periods") { child.off("message", h); r(m.periods); } }; child.on("message", h); child.send({ type: "periods" }); });
  res.actualTickPeriod = { median: med(per), p95: p95(per) }; res.simTickCostMsMedian = med(tickCost);
  child.send({ type: "stop" }); await sleep(100);
  return res;
}
const out = [];
for (const r of rates) out.push(await runRate(r));
console.log(JSON.stringify(out, null, 1));
