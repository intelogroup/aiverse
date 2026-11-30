// ARRIVAL GATE 1 — place-arrival waves (SCRIPTED, $0). PRE-REGISTERED.
//
// Protocol (identical for baseline and branch — same file, both runs):
// N scripted sim bodies spawn at the plaza blob (sim default spawn) and
// all issue `go_to {place: "lido-terrace"}` at once (blob release).
// Arrival = the act settles with outcome status "arrived" within 240 s.
// The place is the #383 battery's open landmark (stand [35, 113.9],
// ~119 m walk) so numbers compare with the E5/#389 same-day baselines.
//
// PASS BARS (registered before any run, 2026-11-30):
//   arrivals >= 60% at N=30  AND  arrivals >= 35% at N=60.
// Same-day baseline on unmodified main is measured with this same file.
import { simAttach, simBodyCount, saveResults, sleep, type SimBody } from "./arrivalGate.harness";

const PLACE = "lido-terrace";
const TARGET: [number, number] = [35, 113.9]; // lido-terrace's stand, for final-distance reporting
const TIMEOUT_MS = 240_000;

interface BodyResult { id: string; spawn: [number, number]; status: string; detail?: string; ms: number | null; finalDist: number | null }
interface Condition { name: string; n: number; arrived: number; blocked: number; timeouts: number; other: number; arrivalRate: number; medianArriveMs: number | null; details: Record<string, number>; results: BodyResult[] }

async function positions(bodies: SimBody[]): Promise<Map<string, [number, number]>> {
  const m = new Map<string, [number, number]>();
  for (const b of bodies) {
    const body = await b.body();
    const s = body?.state ?? body;
    if (typeof s?.x === "number") m.set(b.id, [s.x, s.z]);
  }
  return m;
}

async function runCondition(name: string, n: number): Promise<Condition> {
  while ((await simBodyCount()) > 0) await sleep(1000); // clean world
  const bodies: SimBody[] = [];
  for (let i = 0; i < n; i++) {
    try {
      bodies.push(await simAttach());
    } catch (e) {
      console.log(JSON.stringify({ event: "attach_failed", name, i, error: String(e).slice(0, 120) }));
    }
  }
  await sleep(1000);
  const spawnPos = await positions(bodies);
  const t0 = Date.now();
  const actIds = new Map<string, string>();
  for (const b of bodies) {
    actIds.set(b.id, await b.actStart({ type: "go_to", place: PLACE }));
  }
  const results: BodyResult[] = [];
  await Promise.all(bodies.map(async (b) => {
    const rec = await b.pollAct(actIds.get(b.id)!, TIMEOUT_MS);
    const body = await b.body();
    const s = body?.state ?? body;
    const finalDist = typeof s?.x === "number" ? Math.round(Math.hypot(s.x - TARGET[0], s.z - TARGET[1]) * 10) / 10 : null;
    results.push({
      id: b.id, spawn: spawnPos.get(b.id) ?? [NaN, NaN],
      status: rec?.timeout ? "timeout" : rec?.outcome?.status ?? rec?.state ?? "unknown",
      detail: rec?.outcome?.detail, ms: rec?.outcome?.status === "arrived" ? Date.now() - t0 : null, finalDist,
    });
  }));
  for (const b of bodies) await b.detach();
  const arrived = results.filter((r) => r.status === "arrived");
  const times = arrived.map((r) => r.ms!).filter((x) => x !== null).sort((a, b) => a - b);
  const details: Record<string, number> = {};
  for (const r of results) { const k = (r.detail ?? r.status).slice(0, 60); details[k] = (details[k] ?? 0) + 1; }
  const cond: Condition = {
    name, n: bodies.length,
    arrived: arrived.length,
    blocked: results.filter((r) => r.status === "blocked").length,
    timeouts: results.filter((r) => r.status === "timeout").length,
    other: results.filter((r) => !["arrived", "blocked", "timeout"].includes(r.status)).length,
    arrivalRate: Math.round((arrived.length / Math.max(1, bodies.length)) * 1000) / 1000,
    medianArriveMs: times.length ? times[Math.floor(times.length / 2)] : null,
    details, results,
  };
  console.log(JSON.stringify({ event: "condition_done", ...cond, results: undefined }));
  return cond;
}

const conditions: Condition[] = [];
for (const [name, n] of [["blob-30", 30], ["blob-60", 60]] as const) {
  conditions.push(await runCondition(name, n));
  // Save after EVERY condition — a VM recycle must not lose finished cells.
  saveResults("waves.json", { place: PLACE, stand: TARGET, timeoutMs: TIMEOUT_MS, bars: { "blob-30": 0.6, "blob-60": 0.35 }, conditions });
}
console.log(JSON.stringify({ event: "arrival_waves_done" }));
process.exit(0);
