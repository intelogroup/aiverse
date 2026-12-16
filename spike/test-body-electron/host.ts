// World host running in an Electron utilityProcess. Real-time sim loop; one raw frame per tick.
// Transport: with a MessagePort from the renderer, frames go straight to it. Without one (relay mode) they go to the main process.
import { loadVerseSim } from "../../packages/world-sim/node/loadWorld";
import { WorldService } from "../../packages/world-sim/src/worldService";

const parent = (process as any).parentPort;
const TICK_MS = Number(process.env.TICK_MS || 50);
const { sim } = await loadVerseSim(process.env.ASSETS_DIR!, { navBin: process.env.NAVMESH_BIN });
const world = new WorldService({ sim, leaseS: 1e9 });
let id = "p0", n = 0, acts = 0, seq = 0;
let port: any = null;
const emit = (m: unknown) => (port ?? parent).postMessage(m);
function fresh() { try { world.detach(id); } catch { /* none yet */ } id = `p${++n}`; world.attach(id); }
fresh();

function handle(m: any) {
  if (m.type === "new") { fresh(); emit({ type: "ready", k: m.k }); }
  else if (m.type === "ping") emit({ type: "pong", k: m.k });
  else if (m.type === "act") { acts++; const a = world.act(id, crypto.randomUUID(), m.action); emit({ type: "accepted", k: m.k, state: a.state }); }
  else if (m.type === "stop") process.exit(0);
}
parent.on("message", (e: any) => {
  const m = e.data;
  if (m.type === "port") { port = e.ports[0]; port.on("message", (ev: any) => handle(ev.data)); port.start(); emit({ type: "port-ready" }); }
  else handle(m);
});
setInterval(() => {
  world.tick(TICK_MS / 1000);
  const f = world.frames();
  emit({ type: "frame", seq: seq++, acts, b: f.b[0] ?? null, says: f.say.length });
}, TICK_MS);
parent.postMessage({ type: "up", tickMs: TICK_MS });
