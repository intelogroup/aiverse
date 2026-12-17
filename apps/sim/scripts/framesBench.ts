// Cost of the viewer stream per shard: frames() + JSON encode on the sim, then per-client delta frames (FrameDiffer) with and without
// an interest radius. Scripted walkers like bench.ts; no network, so bytes are JSON.stringify lengths.
//   bun run --cwd apps/sim scripts/framesBench.ts --n 100,150 --seconds 30 --radius 80,150 --poll-ms 150
import { loadVerseSim } from "@aiverse/world-sim/node/loadWorld";
import { AmbientWorld } from "@aiverse/world-sim/ambientWorld";
import { WorldService } from "@aiverse/world-sim/worldService";
import { FrameDiffer, type PoseTuple } from "@aiverse/world-sim/streamProtocol";

const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : d; };
const NS = arg("n", "100,150").split(",").map(Number);
const RADII = arg("radius", "80,150").split(",").map(Number);
const SECONDS = Number(arg("seconds", "30"));
const POLL_MS = Number(arg("poll-ms", "150"));
const VIEWERS = Number(arg("viewers", "20")); // sampled clients per run; totals scale to the shard's players
const HZ = 20, DT = 1 / HZ;
const mulberry32 = (a: number) => () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0; };
const r2 = (x: number) => Math.round(x * 100) / 100;

const { sim } = await loadVerseSim(new URL("../../console/public/assets/", import.meta.url).pathname);
const pts = sim.places.map((p) => p.pos);

async function run(n: number) {
  const rng = mulberry32(7 + n);
  let simT = 0;
  const service = new WorldService({ sim, nowS: () => simT, maxBodies: n + 10, ambient: new AmbientWorld(() => simT) });
  const ids: string[] = [], last = new Map<string, string>();
  for (let i = 0; i < n; i++) {
    const a = pts[Math.floor(rng() * pts.length)]!;
    service.attach(`b${i}`, { x: a[0] + (rng() - 0.5) * 40, z: a[1] + (rng() - 0.5) * 40, maxR: 15 });
    ids.push(`b${i}`);
  }
  let seq = 0;
  const order = (id: string) => { const rec = last.get(id); if (rec && service.actRecord(id, rec)?.state === "running") return; const aid = `a${seq++}`; try { service.act(id, aid, { type: "go_to", place: sim.places[Math.floor(rng() * sim.places.length)]!.id }); last.set(id, aid); } catch { /* refused: try next tick */ } };
  // viewers sit on random bodies (a player's camera follows its own body); one differ per viewer and radius, plus one unfiltered
  const viewer = Array.from({ length: VIEWERS }, (_, i) => ({ body: ids[Math.floor((i * n) / VIEWERS)]!, full: new FrameDiffer(), r: RADII.map(() => new FrameDiffer()) }));
  const pollEvery = Math.max(1, Math.round(POLL_MS / (1000 / HZ)));
  const framesMs: number[] = [], jsonMs: number[] = [], snapBytes: number[] = [], tickMs: number[] = [];
  const bytes = { full: 0, r: RADII.map(() => 0) }; const encMs = { full: 0, r: RADII.map(() => 0) }; const tuples = { full: 0, r: RADII.map(() => 0) };
  let polls = 0, wallMs = 0;
  const ticks = Math.round(SECONDS * HZ);
  for (let k = 0; k < ticks; k++) {
    for (const id of ids) order(id);
    const t0 = performance.now(); simT += DT; service.tick(DT); tickMs.push(performance.now() - t0);
    await new Promise((r) => setImmediate(r));
    if (k < HZ * 5 || k % pollEvery) continue; // warm-up 5 s, then one poll per POLL_MS
    polls++; wallMs += POLL_MS;
    const f0 = performance.now(); const snap = service.frames(); framesMs.push(performance.now() - f0);
    const j0 = performance.now(); const body = JSON.stringify(snap); jsonMs.push(performance.now() - j0); snapBytes.push(body.length);
    const now = k * (1000 / HZ);
    for (const v of viewer) {
      const me = service.body(v.body);
      const e0 = performance.now(); const m = v.full.next(snap.epoch, snap.t, snap.b, now); const s = JSON.stringify(m); encMs.full += performance.now() - e0; bytes.full += s.length; tuples.full += m.b.length;
      RADII.forEach((R, i) => {
        const e1 = performance.now();
        const near = snap.b.filter((p: PoseTuple) => Math.hypot(p[1] / 100 - me.x, p[3] / 100 - me.z) <= R || p[0] === (service as any).sessions?.get(v.body)?.n);
        const mm = v.r[i]!.next(snap.epoch, snap.t, near, now); const ss = JSON.stringify(mm);
        encMs.r[i]! += performance.now() - e1; bytes.r[i]! += ss.length; tuples.r[i]! += mm.b.length;
      });
    }
  }
  const secs = wallMs / 1000, per = (x: number) => r2((x * 8) / 1e6 / secs / VIEWERS); // Mbps per client
  const encPerPoll = (x: number) => r2(x / polls / VIEWERS);
  return {
    n, avgSnapshotBytes: Math.round(snapBytes.reduce((a, b) => a + b, 0) / snapBytes.length),
    tickMs: { p50: r2(pct(tickMs, 0.5)), p99: r2(pct(tickMs, 0.99)) },
    sim: { framesMs: { mean: r2(framesMs.reduce((a, b) => a + b, 0) / framesMs.length), p99: r2(pct(framesMs, 0.99)) }, jsonMs: { mean: r2(jsonMs.reduce((a, b) => a + b, 0) / jsonMs.length), p99: r2(pct(jsonMs, 0.99)) }, snapshotKB: r2(snapBytes.reduce((a, b) => a + b, 0) / snapBytes.length / 1024), toGatewayMbps: r2((snapBytes.reduce((a, b) => a + b, 0) * 8) / 1e6 / secs) },
    perClient: {
      unfiltered: { mbps: per(bytes.full), encodeMsPerPoll: encPerPoll(encMs.full), tuplesPerPoll: r2(tuples.full / polls / VIEWERS) },
      ...Object.fromEntries(RADII.map((R, i) => [`radius${R}m`, { mbps: per(bytes.r[i]!), encodeMsPerPoll: encPerPoll(encMs.r[i]!), tuplesPerPoll: r2(tuples.r[i]! / polls / VIEWERS) }])),
    },
    shardEgressMbpsAt100Clients: { unfiltered: r2(per(bytes.full) * 100), ...Object.fromEntries(RADII.map((R, i) => [`radius${R}m`, r2(per(bytes.r[i]!) * 100)])) },
  };
}
const out = []; for (const n of NS) out.push(await run(n));
console.log(JSON.stringify(out, null, 1));
