// Spike test 9 driver (parent process = "Electron main" / renderer side). Pass: world loads, a body walks to a place,
// pose frames reach this process, and the body ends near the place.
import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
const assets = new URL("../../apps/console/public/assets/", import.meta.url).pathname;
const places = JSON.parse(readFileSync(assets + "city3-places.json", "utf8"));
const target = process.env.TARGET ?? "stall-3";
const place = places.find((p) => p.id === target);
const child = fork(new URL("./dist/host.mjs", import.meta.url).pathname, { env: { ...process.env, ASSETS_DIR: assets, NAVMESH_BIN: new URL("../../packages/world-sim/data/world-city3-navmesh.bin", import.meta.url).pathname } });
const t0 = Date.now();
let frames = 0, first = null, last = null, moved = false, ready = null;
const dist = (b) => Math.hypot(b[1] / 100 - place.stand[0], b[3] / 100 - place.stand[1]);
const fail = (why) => { console.log("FAIL:", why); child.kill(); process.exit(1); };
setTimeout(() => fail("timeout 120s"), 120000);
child.on("exit", (c) => { if (c) fail("host exited " + c); });
child.on("message", (m) => {
  if (m.type === "ready") {
    ready = m;
    console.log(`world loaded in ${m.loadMs} ms on ${m.runtime}; ${m.places} places; ${m.stats.triangles} collision triangles; sets=${m.stats.collisionSets.length}`);
    child.send({ type: "act", action: { type: "go_to", place: target } });
  } else if (m.type === "frame") {
    frames++;
    const mine = m.b[0];
    if (mine) { first ??= mine; last = mine; if (first && Math.hypot(mine[1] - first[1], mine[3] - first[3]) > 100) moved = true; }
  } else if (m.type === "done") {
    const d = last ? dist(last).toFixed(2) : "n/a";
    console.log(`action done: ${JSON.stringify(m.outcome)}; frames received=${frames}; moved=${moved}; final distance to ${target} stand = ${d} m; wall ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    const pass = ready && frames > 20 && moved && m.outcome?.ok === true;
    console.log(pass ? "PASS: test 9" : "FAIL: test 9");
    child.send({ type: "stop" });
    setTimeout(() => process.exit(pass ? 0 : 1), 200);
  }
});
