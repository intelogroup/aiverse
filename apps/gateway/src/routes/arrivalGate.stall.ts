// ARRIVAL GATE 1 — walked-in crowd stall battery (SCRIPTED, $0).
// PRE-REGISTERED. This is the Phase 0 B2 protocol, unchanged in shape:
// 8 sim bodies WALK to the stall's approach point and idle there (the
// soak's real crowd geometry — spawned rings cannot reproduce it), then
// ONE gateway agent runs the RAW protocol: go_to the approach point,
// then interact with the stall's verb. Success = the interact settles
// with consumed === the stall id. 20 trials, stalls alternated by
// availability (apple portions=1/refill 60 s, water portions=4).
//
// PASS BAR (registered before any run, 2026-11-30): >= 18/20 consumed.
// Phase 0 baseline for this protocol on the old stack: 0/20.
import { makeAgent, simAttach, simBodyCount, sweepGatewayBodies, saveResults, sleep, type GwAgent, type SimBody } from "./arrivalGate.harness";

const APPLE = { id: "stall-apple", verb: "eat", approach: [26.31, 28.81] as [number, number] };
const WATER = { id: "stall-water", verb: "drink", approach: [17.55, 40.81] as [number, number] };
const STALLS = [APPLE, WATER];
const out: Record<string, unknown> = {};
const outcomeOf = (settled: any) => settled?.outcome ?? settled;
const consumedOf = (settled: any) => settled?.consumed ?? null;

out.sweptBodies = await sweepGatewayBodies();
await sleep(1000);

let scout: GwAgent | null = null;
async function getScout(): Promise<GwAgent> {
  if (scout) return scout;
  scout = await makeAgent("ArrivalGate Scout", "cipher");
  await scout.act({ type: "go_to", point: [22, 35] }, 90_000);
  return scout;
}
async function pickAvailableStall(prefer: number): Promise<typeof APPLE | null> {
  const s = await getScout();
  for (let i = 0; i < 18; i++) {
    const obs = await s.observe();
    const list = obs?.observation?.stallConsumables ?? obs?.stallConsumables ?? [];
    const avail: Record<string, boolean> = {};
    for (const x of list) avail[x.id] = Boolean(x.available);
    const order = [STALLS[prefer % 2], STALLS[(prefer + 1) % 2]];
    for (const st of order) if (avail[st.id]) return st;
    await sleep(10_000);
  }
  return null;
}

const agent = await makeAgent("ArrivalGate raw-walkedcrowd", "remy");
const results: any[] = [];
for (let t = 0; t < 20; t++) {
  const stall = await pickAvailableStall(t);
  if (!stall) { results.push({ trial: t, ok: false, error: "no_stock_after_wait" }); continue; }
  // Walk the crowd in: 8 bodies go_to the approach point, then idle.
  const crowd: SimBody[] = [];
  for (let i = 0; i < 8; i++) crowd.push(await simAttach());
  await Promise.all(crowd.map(async (c) => { try { await c.act({ type: "go_to", point: stall.approach }, 90_000); } catch { /* blocked is fine — they are the plug */ } }));
  let nearest = Infinity, within1 = 0;
  for (const c of crowd) {
    const b = await c.body();
    const s = b?.state ?? b;
    if (typeof s?.x === "number") {
      const d = Math.hypot(s.x - stall.approach[0], s.z - stall.approach[1]);
      nearest = Math.min(nearest, d);
      if (d <= 1.0) within1++;
    }
  }
  await agent.tool("body_detach", {});
  await sleep(300);
  await agent.tool("body_attach", { body: "remy" });
  const t0 = Date.now();
  const steps: any[] = [];
  const go = await agent.act({ type: "go_to", point: stall.approach }, 90_000);
  steps.push({ step: "go_to", outcome: outcomeOf(go.settled) });
  const it = await agent.act({ type: "interact", target: stall.id, verb: stall.verb }, 60_000);
  steps.push({ step: "interact", outcome: outcomeOf(it.settled), consumed: consumedOf(it.settled) });
  const ok = consumedOf(it.settled) === stall.id;
  results.push({ trial: t, stall: stall.id, ok, ms: Date.now() - t0, crowdWithin1m: within1, crowdNearestM: nearest === Infinity ? null : Math.round(nearest * 100) / 100, steps });
  for (const c of crowd) await c.detach();
  console.log(JSON.stringify({ event: "stall_trial", trial: t, stall: stall.id, ok, within1, nearest: results[results.length - 1].crowdNearestM }));
}
await agent.tool("body_detach", {});
await agent.close();
const okCount = results.filter((r) => r.ok).length;
out.cell = { name: "raw-walkedcrowd", trials: results.length, successes: okCount, rate: Math.round((okCount / Math.max(1, results.length)) * 1000) / 1000, results };
out.simBodiesAtEnd = await simBodyCount();
saveResults("stall-walked.json", out);
console.log(JSON.stringify({ event: "stall_done", rate: (out.cell as { rate: number }).rate }));
process.exit(0);
