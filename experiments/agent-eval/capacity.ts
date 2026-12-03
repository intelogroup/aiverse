// Capacity ramp with scripted bodies (no model calls) through the real gateway into the real sim. Local only.
//   bun capacity.ts [levels=25,50,100,200] [seconds=60]
// Pass bar per level: no 5xx except world_full at the cap, no failed requests, observe p95 < 250 ms, act p95 < 500 ms.
const GW = process.env.GW ?? "http://localhost:4310";
if (!/^http:\/\/(localhost|127\.0\.0\.1):/.test(GW)) throw new Error("local gateway only");
const LEVELS = (process.argv[2] ?? "25,50,100,200").split(",").map(Number);
const SECONDS = Number(process.argv[3] ?? 60);
const run = Math.random().toString(36).slice(2, 6);

let ip = 0;
const samples: { route: string; status: number; ms: number; code?: string }[] = [];
async function call(method: string, path: string, token?: string, body?: unknown, route?: string) {
  ip++;
  const t0 = performance.now();
  try {
    const res = await fetch(GW + path, {
      method,
      headers: { "content-type": "application/json", "x-forwarded-for": `10.${(ip >> 16) & 255}.${(ip >> 8) & 255}.${ip & 255}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const data: any = await res.json().catch(() => null);
    if (route) samples.push({ route, status: res.status, ms: performance.now() - t0, code: res.status >= 400 || data?.act?.outcome?.ok === false ? String(data?.error ?? data?.act?.outcome?.status) : undefined });
    return { status: res.status, data };
  } catch (e) {
    if (route) samples.push({ route, status: 0, ms: performance.now() - t0, code: (e as Error).name });
    return { status: 0, data: null as any };
  }
}

const owners: string[] = [];
const bots: string[] = [];
async function grow(to: number) {
  while (bots.length < to) {
    // The world admits 2 agents per owner (owner_cap).
    if (bots.length % 2 === 0)
      owners.push((await call("POST", "/owners/register", undefined, { email: `cap-${run}-${owners.length}@example.test`, password: "password123" })).data.token);
    const owner = owners[Math.floor(bots.length / 2)]!;
    const a = await call("POST", "/owners/agents", owner, { name: `cap-${run}-${bots.length}` });
    const id = a.data.agent.id;
    await call("PATCH", `/owners/agents/${id}/wallet`, owner, { autonomyMode: "autonomous" });
    const v = await call("POST", `/owners/agents/${id}/visits`, owner, { minutes: 60, maxActions: 2000 });
    if (v.status >= 300) throw new Error(`visit ${v.status} ${JSON.stringify(v.data)}`);
    bots.push(a.data.agentToken);
  }
}

const pct = (xs: number[], p: number) => (xs.length ? Math.round(xs.sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!) : 0);
const procs = () => {
  const pids = (port: number) => new TextDecoder().decode(Bun.spawnSync(["lsof", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"]).stdout).trim().split("\n")[0];
  // Sample the processes actually under test: the gateway port from GW, the sim port from SIM_PORT (was fixed at 4310/3320).
  return [Number(new URL(GW).port || 80), Number(process.env.SIM_PORT ?? 3320)].map((port) => new TextDecoder().decode(Bun.spawnSync(["ps", "-o", "%cpu=,rss=", "-p", String(pids(port))]).stdout).trim().split(/\s+/).map(Number));
};

for (const level of LEVELS) {
  await grow(level);
  const places: any = (await call("GET", "/world/places", bots[0])).data;
  const names: string[] = (Array.isArray(places) ? places : places?.places ?? []).map((p: any) => p.id ?? p.name).filter(Boolean);
  samples.length = 0;
  const attach = await Promise.all(bots.slice(0, level).map((t) => call("POST", "/world/body", t, {}, "attach")));
  const inside = bots.slice(0, level).filter((_, i) => attach[i]!.status < 300);
  const end = Date.now() + SECONDS * 1000;
  const usage: number[][][] = [];
  const sampler = setInterval(() => usage.push(procs()), 5000);
  await Promise.all(inside.map(async (token, i) => {
    await Bun.sleep((i / inside.length) * 2000);
    for (let tick = 0; Date.now() < end; tick++) {
      const t0 = Date.now();
      await call("GET", "/world/observe", token, undefined, "observe");
      if (tick % 5 === 1 && names.length) {
        await call("POST", "/world/act", token, { id: `s${level}-${tick}`, action: { type: "stop" } }, "act");
        await call("POST", "/world/act", token, { id: `g${level}-${tick}`, action: { type: "go_to", place: names[(i + tick) % names.length] } }, "act");
      }
      if (tick % 10 === 7) await call("POST", "/world/act", token, { id: `y${level}-${tick}`, action: { type: "say", text: `hello from bot ${i}` } }, "act");
      await Bun.sleep(Math.max(0, 2000 - (Date.now() - t0)));
    }
  }));
  clearInterval(sampler);
  const report: Record<string, unknown> = {};
  for (const route of ["attach", "observe", "act"]) {
    const rows = samples.filter((s) => s.route === route);
    const codes: Record<string, number> = {};
    for (const r of rows) if (r.code) codes[`${r.status} ${r.code}`] = (codes[`${r.status} ${r.code}`] ?? 0) + 1;
    report[route] = { n: rows.length, p50: pct(rows.map((r) => r.ms), 50), p95: pct(rows.map((r) => r.ms), 95), p99: pct(rows.map((r) => r.ms), 99), codes };
  }
  const bad = samples.filter((s) => s.status === 0 || (s.status >= 500 && s.code !== "world_full")).length;
  const max = (proc: number, i: number) => Math.max(0, ...usage.map((u) => u[proc]![i] ?? 0));
  const pass = bad === 0 && (report.observe as any).p95 < 250 && (report.act as any).p95 < 500;
  console.log(JSON.stringify({ level, inside: inside.length, pass, bad, gwCpu: max(0, 0), gwMB: Math.round(max(0, 1) / 1024), simCpu: max(1, 0), simMB: Math.round(max(1, 1) / 1024), places: names.length, ...report }));
  await Promise.all(inside.map((t) => call("DELETE", "/world/body", t)));
}
