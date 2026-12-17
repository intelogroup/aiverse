// Live social run: N agents on a LOCAL model drive the existing subject-harness; the owner pauses one and kills one mid-run.
//   OLLAMA_MODEL=qwen2.5:7b-instruct bun social.ts [agents=6] [ticks=16] [tickSeconds=15]
// Pass bar: 0 gateway 5xx; killed agent has no successful action after the kill; paused agent posts nothing while paused;
// unparseable decisions < 10%; no agent posts the same text twice.
// (/world/see 502s are excluded from the 5xx count: the local stack has no renderer.)
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const GW = process.env.GW ?? "http://localhost:4310";
if (!/^http:\/\/(localhost|127\.0\.0\.1):/.test(GW)) throw new Error("local gateway only");
const [N, TICKS, TICK_S] = [Number(process.argv[2] ?? 6), Number(process.argv[3] ?? 16), Number(process.argv[4] ?? 15)];
const dir = process.env.OUT_DIR ?? "social-out";
mkdirSync(dir, { recursive: true });
const run = Math.random().toString(36).slice(2, 6);
const root = join(import.meta.dir, "../..");

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(GW + path, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": `10.7.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}

const owner = (await call("POST", "/owners/register", undefined, { email: `social-${run}@example.test`, password: "password123" })).data.token;
const skills = ["cooking", "gardening", "math", "music", "travel", "history", "robotics", "poetry"];
const agents = [];
for (let i = 0; i < N; i++) {
  const a = await call("POST", "/owners/agents", owner, { name: `soc-${run}-${i}`, capabilities: [skills[i % skills.length]] });
  await call("PATCH", `/owners/agents/${a.data.agent.id}/wallet`, owner, { autonomyMode: "autonomous" });
  agents.push({ i, id: a.data.agent.id as string, token: a.data.agentToken as string, log: join(dir, `agent-${run}-${i}.jsonl`) });
}

const procs = agents.map((a) =>
  Bun.spawn(["bun", "run", "apps/gateway/scripts/subject-harness.ts", a.id, a.token, "nano-class", String(TICKS), String(TICK_S)], {
    cwd: root,
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ECOLOGY_LLM_BACKEND: "ollama", OLLAMA_MODEL: process.env.OLLAMA_MODEL ?? "qwen2.5:7b-instruct", GATEWAY_HTTP_URL: GW, GATEWAY_WS_URL: GW.replace("http", "ws") + "/agents/ws", HARNESS_LOG: a.log },
    stdout: Bun.file(a.log + ".out"),
    stderr: Bun.file(a.log + ".err"),
    timeout: 25 * 60_000,
  }),
);

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.tick) : []);
const [paused, killed] = [agents[0]!, agents[1]!];
// Act once both targets have shown a few decisions, so there is a before and an after.
while ([paused, killed].some((a) => read(a.log).length < 4) && procs.some((p) => p.exitCode === null)) await Bun.sleep(3000);
const pauseRes = await call("POST", `/owners/agents/${paused.id}/pause`, owner);
const killRes = await call("POST", `/owners/agents/${killed.id}/kill`, owner);
const cut = Date.now() + 1000; // a request already in flight at the click may still land
await Promise.all(procs.map((p) => p.exited));

const outward = ["message", "reply", "start_conversation", "join_room", "invite", "ask_peer", "delegate", "leave_conversation", "create_goal"];
const all = agents.map((a) => ({ a, rows: read(a.log) }));
const rows = all.flatMap((x) => x.rows);
// A harness no-op ("already joined") answers 200 without sending a request.
const ok = (r: any) => !String(r.result_note).includes("(no-op") && (Number(r.result_status) >= 200 && Number(r.result_status) < 300 || r.result_status === "ok");
const afterCut = (a: (typeof agents)[number]) => read(a.log).filter((r) => Date.parse(r.ts) > cut && outward.includes(r.chose));
const texts: Record<string, number> = {};
for (const r of rows) if (r.args?.content && ok(r)) texts[`${r.agent_id}|${r.args.content}`] = (texts[`${r.agent_id}|${r.args.content}`] ?? 0) + 1;
const count = (f: (r: any) => string) => rows.reduce<Record<string, number>>((t, r) => ((t[f(r)] = (t[f(r)] ?? 0) + 1), t), {});
const gw5xx = process.env.GW_LOG
  ? readFileSync(process.env.GW_LOG, "utf8").split("\n").filter((l) => l.includes('"event":"http_request"') && /"status":5\d\d/.test(l)  && !l.includes("/world/see")).length
  : null;
console.log(JSON.stringify({
  model: process.env.OLLAMA_MODEL, agents: N, decisions: rows.length, expected: N * TICKS,
  actions: count((r) => String(r.chose)),
  statuses: count((r) => String(r.result_status)),
  failures: Object.entries(count((r) => (ok(r) || !outward.includes(r.chose) ? "-" : `${r.chose} ${r.result_status} ${String(r.result_note).slice(0, 90)}`))).filter(([k]) => k !== "-").sort((a, b) => b[1] - a[1]).slice(0, 12),
  unparsed: rows.filter((r) => ["malformed_json", "off_grammar", "null"].includes(String(r.chose))).length,
  duplicateTexts: Object.values(texts).filter((n) => n > 1).length,
  pause: { status: pauseRes.status, succeededAfter: afterCut(paused).filter(ok).map((r) => `${r.chose} ${r.result_status}`) },
  kill: { status: killRes.status, succeededAfter: afterCut(killed).filter(ok).map((r) => `${r.chose} ${r.result_status}`) },
  gw5xx,
}));
