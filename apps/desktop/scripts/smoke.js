// Real-Electron smoke test: serve a local page, launch the shell against it,
// assert the hardening facts, then check the single-instance lock.
// Run: node scripts/smoke.js   (needs `npm install` in apps/desktop first)
const http = require("node:http");
const { spawn } = require("node:child_process");
const path = require("node:path");
const assert = require("node:assert");
const os = require("node:os");
const fs = require("node:fs");

const electron = require("electron");
const root = path.join(__dirname, "..");

const server = http.createServer((_req, res) => {
  res.setHeader("content-type", "text/html");
  res.end("<!doctype html><title>smoke</title><h1>aiverse test page</h1>");
});

function launch(env, userData) {
  return spawn(electron, [root, `--user-data-dir=${userData}`], {
    env: { ...process.env, AIVERSE_DESKTOP_HIDDEN: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

server.listen(0, "127.0.0.1", async () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "aiverse-desktop-smoke-"));
  let failed = false;
  try {
    // 1. hardening facts
    const first = launch({ AIVERSE_CONSOLE_URL: url, AIVERSE_DESKTOP_SMOKE: "1" }, userData);
    let out = "";
    first.stdout.on("data", (d) => (out += d));
    first.stderr.on("data", (d) => (out += d));
    const code = await new Promise((r) => first.on("exit", r));
    const line = out.split("\n").find((l) => l.startsWith("SMOKE "));
    assert.ok(line, `no SMOKE line (exit ${code}):\n${out.slice(-800)}`);
    const f = JSON.parse(line.slice(6));
    assert.strictEqual(f.bridge, "object", "bridge missing");
    assert.deepStrictEqual(f.keys, ["appVersion", "platform", "signOut"], "bridge exposes more than steps 1-2 allow");
    assert.strictEqual(f.frozen, true);
    assert.notStrictEqual(f.camera, "granted", "camera was granted");
    assert.notStrictEqual(f.screen, "granted", "screen capture was granted");
    assert.deepStrictEqual(f.signOut, { had: true, ok: true, tokenAfter: null, cookieAfter: "" }, "signOut did not wipe storage");
    assert.strictEqual(f.platform, process.platform);
    assert.match(f.appVersion, /^\d+\.\d+\.\d+/);
    assert.strictEqual(f.require, "undefined", "page can see require");
    assert.strictEqual(f.process, "undefined", "page can see process");
    assert.strictEqual(f.urlAfterEvilNav, f.urlBefore, "navigation to a foreign origin was not blocked");
    assert.strictEqual(f.windowCountAfterOpen, f.windowCount, "window.open created a window");
    console.log("ok hardening:", JSON.stringify(f));

    // 2. single-instance lock: the second launch must exit on its own while the first lives
    const holder = launch({ AIVERSE_CONSOLE_URL: url }, userData);
    await new Promise((r) => setTimeout(r, 4000));
    const second = launch({ AIVERSE_CONSOLE_URL: url }, userData);
    const secondCode = await Promise.race([
      new Promise((r) => second.on("exit", r)),
      new Promise((r) => setTimeout(() => r("still-running"), 8000)),
    ]);
    holder.kill();
    if (secondCode === "still-running") second.kill();
    assert.notStrictEqual(secondCode, "still-running", "second instance did not quit");
    console.log("ok single-instance: second launch exited with code", secondCode);
  } catch (e) {
    failed = true;
    console.error("SMOKE FAILED:", e.message);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
    server.close();
    process.exit(failed ? 1 : 0);
  }
});
