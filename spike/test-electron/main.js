// Spike: can an Electron main process drive the native `ptts` Phonon binary (no Python)? Measures a one-shot spawn (includes model load each time).
const { app, BrowserWindow } = require("electron");
const { spawn } = require("node:child_process");
const { statSync } = require("node:fs");
const PTTS = process.env.PTTS_BIN;
function say(text, out) {
  return new Promise((resolve, reject) => {
    const t = performance.now();
    const p = spawn(PTTS, ["--lang", "en", "--quant", "q8_0", "-o", out, text], { stdio: ["ignore", "pipe", "pipe"] });
    let err = ""; p.stderr.on("data", (d) => (err += d));
    p.on("exit", (c) => (c === 0 ? resolve(performance.now() - t) : reject(new Error(`ptts exit ${c}: ${err.slice(-300)}`))));
  });
}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 320, height: 200, show: false });   // proves a real Chromium window opens under Electron
  await win.loadURL("data:text/html,<h1>spike</h1>");
  console.log("electron", process.versions.electron, "node", process.versions.node, "chromium", process.versions.chrome);
  const text = "Sure, heading to stall three now.";
  try {
    for (let i = 0; i < 4; i++) {
      const ms = await say(text, process.env.OUT_WAV);
      console.log(`${i === 0 ? "cold" : "warm"} spawn -> wav written: ${ms.toFixed(0)} ms (${statSync(process.env.OUT_WAV).size} bytes)`);
    }
    app.exit(0);
  } catch (e) { console.log("FAIL", e.message); app.exit(1); }
});
