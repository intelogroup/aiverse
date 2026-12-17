// Spike test 9 (pivot.md): the world host. Runs in a child process on plain Node (stands in for Electron's utilityProcess).
// Loads the shipped City 3 world, attaches one body, serves commands from the parent, ticks at 50 ms, streams frames back.
import { loadVerseSim } from "../../packages/world-sim/node/loadWorld";
import { WorldService } from "../../packages/world-sim/src/worldService";

const assets = process.env.ASSETS_DIR!;
const t0 = performance.now();
const { sim, stats } = await loadVerseSim(assets, { navBin: process.env.NAVMESH_BIN });
const world = new WorldService({ sim, leaseS: 1e9 });
const loadMs = Math.round(performance.now() - t0);
const ME = "player-1";
world.attach(ME);
process.send!({ type: "ready", loadMs, stats, places: world.places().length, runtime: process.versions.bun ? "bun" : "node " + process.version });

let lastAct: ReturnType<WorldService["act"]> | null = null;
process.on("message", (m: any) => {
  if (m.type === "act") {
    lastAct = world.act(ME, crypto.randomUUID(), m.action);
    process.send!({ type: "accepted", state: lastAct.state });
  } else if (m.type === "stop") {
    process.exit(0);
  }
});

let wasRunning = false;
setInterval(() => {
  world.tick(0.05);
  const f = world.frames();
  process.send!({ type: "frame", t: f.t, b: f.b });
  const running = lastAct?.state === "running";
  if (wasRunning && !running) process.send!({ type: "done", outcome: lastAct?.outcome, body: world.body(ME) });
  wasRunning = running;
}, 50);
