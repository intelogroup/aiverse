// Word -> body latency host: a real-time sim loop in a child process (stands in for Electron's utilityProcess).
// Streams one raw frame per tick to the parent, like the frame stream the renderer would read. TICK_MS sets the sim/stream rate.
import { loadVerseSim } from "../../packages/world-sim/node/loadWorld";
import { WorldService } from "../../packages/world-sim/src/worldService";

const TICK_MS = Number(process.env.TICK_MS || 50);
const { sim } = await loadVerseSim(process.env.ASSETS_DIR!, { navBin: process.env.NAVMESH_BIN });
const world = new WorldService({ sim, leaseS: 1e9 });
let id = "p0", n = 0;
const send = (m: unknown) => process.send!(m);
function fresh() { try { world.detach(id); } catch { /* none yet */ } id = `p${++n}`; world.attach(id); }
fresh();
let acts = 0, seq = 0, last = performance.now(), periods: number[] = [];
setInterval(() => {
  const now = performance.now(); periods.push(now - last); last = now; if (periods.length > 200) periods.shift();
  const t = performance.now();
  world.tick(TICK_MS / 1000);
  const tickMs = performance.now() - t;
  const f = world.frames();
  send({ type: "frame", seq: seq++, acts, b: f.b[0] ?? null, says: f.say.length, tickMs });
}, TICK_MS);
process.on("message", (m: any) => {
  if (m.type === "new") { fresh(); send({ type: "ready" }); }
  else if (m.type === "ping") send({ type: "pong", k: m.k });
  else if (m.type === "act") { acts++; const a = world.act(id, crypto.randomUUID(), m.action); send({ type: "accepted", k: m.k, state: a.state, outcome: a.outcome ?? null }); }
  else if (m.type === "periods") send({ type: "periods", periods });
  else if (m.type === "stop") process.exit(0);
});
send({ type: "up", tickMs: TICK_MS });
