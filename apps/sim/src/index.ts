// apps/sim — the server-side world: loads City 3 once, ticks every agent's body in real time, and serves the gateway over a private port.
//   SIM_INTERNAL_SECRET  required (>= 32 chars): the gateway presents it on every call
//   SHARD_ID, SHARD_WS_URL, REDIS_URL, SHARD_DRAIN_MS  optional shard-host mode (see ./shardHost.ts)
//   SIM_PORT (3020), SIM_HOST (127.0.0.1), SIM_ASSETS_DIR (apps/console/public/assets), SIM_MAX_BODIES (200)
import { loadVerseSim } from "@aiverse/world-sim/node/loadWorld";
import { AmbientWorld } from "@aiverse/world-sim/ambientWorld";
import { WorldService } from "@aiverse/world-sim/worldService";
import { createSimServer } from "./server";
import { startShardHost } from "./shardHost";
import { SHARD_WS_PATH, shardWsHandlers, upgradeShardWs } from "./shardWs";

const secret = process.env.SIM_INTERNAL_SECRET ?? "";
if (secret.length < 32) throw new Error("SIM_INTERNAL_SECRET must contain at least 32 characters");
const assets = process.env.SIM_ASSETS_DIR ?? new URL("../../console/public/assets/", import.meta.url).pathname;

const { sim, stats } = await loadVerseSim(assets);
console.log(JSON.stringify({ event: "sim_loaded", ...stats }));
// SIM_AMBIENT=0 turns the resident cars and pedestrians off.
const maxBodies = Number(process.env.SIM_MAX_BODIES ?? 200);
const TICK_MS = 50;
const service = new WorldService({ sim, maxBodies, movableProps: process.env.SIM_MOVABLE_PROPS === "1", stallConsumables: process.env.SIM_STALL_CONSUMABLES === "1", movementEnergy: process.env.SIM_MOVEMENT_ENERGY === "1", ambient: process.env.SIM_AMBIENT === "0" ? undefined : new AmbientWorld() });
const app = createSimServer({ service, secret, maxBodies, tickMs: TICK_MS });

// SHARD_ID set = this sim is a shard host: it registers in the directory and accepts ticketed player sockets on /shard/ws.
// Unset = unchanged behavior (no Redis, no socket path). Registered before listening is harmless: tickets live 30 s.
const shardHost = await startShardHost(process.env, service);

const server = Bun.serve({
  hostname: process.env.SIM_HOST ?? "127.0.0.1",
  port: Number(process.env.SIM_PORT ?? 3020),
  fetch: (req, srv) => (shardHost && new URL(req.url).pathname === SHARD_WS_PATH ? upgradeShardWs(req, srv) : app.fetch(req)),
  websocket: shardHost ? shardWsHandlers(shardHost.sessions) : { message() {} },
});
console.log(JSON.stringify({ event: "sim_listening", url: server.url.toString() }));

// Real-time loop: advance the world by the wall time since the last tick, capped so one stall cannot become a burst of catch-up work.
let last = performance.now();
let slow = 0;
const loop = setInterval(() => {
  const t = performance.now();
  const dt = Math.min((t - last) / 1000, 0.25);
  last = t;
  service.tick(dt);
  app.expire();
  const cost = performance.now() - t;
  app.recordTick(cost);
  if (cost > 100 && ++slow % 20 === 1) console.warn(JSON.stringify({ event: "sim_slow_tick", ms: Math.round(cost), bodies: service.bodyCount }));
}, TICK_MS);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await shardHost?.shutdown().catch((e) => console.error(JSON.stringify({ event: "shard_shutdown_error", error: String(e) }))); // stop admitting first, keep serving during the grace
  clearInterval(loop);
  server.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
