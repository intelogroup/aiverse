// Desktop perf probe. Inert unless AIVERSE_DESKTOP_PERF=1. Lives entirely in the main process: it injects
// a read-only recorder into the page, drives the keyboard with sendInputEvent, and writes one JSON report.
// No preload bridge key is added, so the page gains no new capability (smoke test still pins the bridge).
const fs = require("node:fs");
const path = require("node:path");

const MOVE_MS = 30000;
const READY_TIMEOUT_MS = 120000;

const enabled = (env) => env.AIVERSE_DESKTOP_PERF === "1";

const q = (sorted, p) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]) : null);
function summarizeGaps(gaps) {
  const s = [...gaps].sort((a, b) => a - b);
  return { n: s.length, p50: q(s, 0.5), p95: q(s, 0.95), p99: q(s, 0.99), max: q(s, 1), over50: s.filter((x) => x > 50).length, over100: s.filter((x) => x > 100).length };
}
const phase = (p) => ({
  frames: summarizeGaps(p.gaps),
  longTasks: { n: p.longTasks.length, max: p.longTasks.length ? Math.max(...p.longTasks) : 0 },
  heapMB: { first: p.heapMB[0] ?? null, last: p.heapMB.at(-1) ?? null, peak: p.heapMB.length ? Math.max(...p.heapMB) : null },
});
const buildReport = ({ env, readyMs, load, movement }) => ({ env, readyMs, load: phase(load), movement: phase(movement) });

// Runs in the page's main world. Reads only; `.w-load` is the console's loading overlay.
const PAGE_SCRIPT = `(() => {
  if (window.__aivPerf) return true;
  const st = window.__aivPerf = { phase: "load", ready: null, t0: performance.now(), seen: false,
    load: { gaps: [], longTasks: [], heapMB: [] }, movement: { gaps: [], longTasks: [], heapMB: [] } };
  let last = performance.now();
  const loop = (n) => {
    st[st.phase].gaps.push(n - last); last = n;
    if (document.querySelector(".w-load")) st.seen = true;
    else if (st.seen && st.ready === null) st.ready = n - st.t0;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  try { new PerformanceObserver((l) => l.getEntries().forEach((e) => st[st.phase].longTasks.push(Math.round(e.duration)))).observe({ entryTypes: ["longtask"] }); } catch (e) {}
  setInterval(() => { const m = performance.memory; if (m) st[st.phase].heapMB.push(Math.round(m.usedJSHeapSize / 1048576)); }, 1000);
  return true;
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(win, app, env = process.env) {
  const wc = win.webContents;
  const get = (expr) => wc.executeJavaScript(expr);
  wc.on("dom-ready", () => { wc.executeJavaScript(PAGE_SCRIPT).catch(() => {}); });
  let readyMs = null;
  try {
    const t0 = Date.now();
    while (Date.now() - t0 < READY_TIMEOUT_MS) {
      await sleep(500);
      readyMs = await get("window.__aivPerf ? window.__aivPerf.ready : null").catch(() => null);
      if (readyMs !== null) break;
    }
    if (readyMs !== null) {
      await get('window.__aivPerf.phase = "movement"');
      wc.focus();
      wc.sendInputEvent({ type: "keyDown", keyCode: "w" });
      await sleep(MOVE_MS);
      wc.sendInputEvent({ type: "keyUp", keyCode: "w" });
    }
    const st = await get("window.__aivPerf").catch(() => null);
    const gpu = await app.getGPUInfo("basic").then((i) => i && i.auxAttributes && i.auxAttributes.glRenderer).catch(() => null);
    const report = buildReport({
      env: { electron: process.versions.electron, chrome: process.versions.chrome, platform: process.platform, arch: process.arch, app: app.getVersion(), gpu: gpu || null, url: wc.getURL() },
      readyMs: readyMs === null ? null : Math.round(readyMs),
      load: st ? st.load : { gaps: [], longTasks: [], heapMB: [] },
      movement: st ? st.movement : { gaps: [], longTasks: [], heapMB: [] },
    });
    const out = env.AIVERSE_DESKTOP_PERF_OUT || path.join(app.getPath("userData"), `perf-report-${Date.now()}.json`);
    fs.writeFileSync(out, JSON.stringify(report, null, 2));
    console.log("PERF " + JSON.stringify({ file: out, readyMs: report.readyMs, p95: report.movement.frames.p95, max: report.movement.frames.max }));
  } catch (e) {
    console.log("PERF_ERROR " + String(e && e.message ? e.message : e));
  }
  if (!env.AIVERSE_DESKTOP_PERF_KEEP) app.quit();
}

module.exports = { enabled, summarizeGaps, buildReport, PAGE_SCRIPT, run };
