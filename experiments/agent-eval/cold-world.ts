// A cold model gets only the gateway's own /llms.txt and an agent token, and must live one short visit.
// Pass/fail is read from server responses, never from what the model says it did. Local gateway only.
//   bun --preload ./spend-guard.ts cold-world.ts <model> [trials]      model: openrouter id, or ollama/<name>
import { appendFileSync } from "node:fs";

const GW = process.env.GW ?? "http://localhost:4310";
if (!/^http:\/\/(localhost|127\.0\.0\.1):/.test(GW)) throw new Error("local gateway only");
const MAX_TURNS = Number(process.env.MAX_TURNS ?? 24);
const OUT = process.env.OUT ?? "cold-world.jsonl";
const [model, trials = "2"] = process.argv.slice(2);
if (!model) throw new Error("usage: cold-world.ts <model> [trials]");

let n = Math.floor(Math.random() * 60000);
async function call(method: string, path: string, token?: string, body?: unknown) {
  n++;
  const res = await fetch(GW + path, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: method === "GET" || body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, text };
}

async function provision() {
  const tag = Math.random().toString(36).slice(2, 8);
  const owner = (await call("POST", "/owners/register", undefined, { email: `cold-${tag}@example.test`, password: "password123" })).data.token;
  const a = await call("POST", "/owners/agents", owner, { name: `cold-${tag}`, capabilities: ["explore"] });
  const id = a.data.agent.id;
  await call("PATCH", `/owners/agents/${id}/wallet`, owner, { autonomyMode: "autonomous" });
  const v = await call("POST", `/owners/agents/${id}/visits`, owner, { minutes: 15, maxActions: 60 });
  if (v.status >= 300) throw new Error(`visit ${v.status} ${v.text.slice(0, 200)}`);
  return { token: a.data.agentToken as string };
}

// Scripted agent: must score 5/5, otherwise the scorer or the stack is wrong, not the model.
function oracle(messages: { role: string; content: string }[]): string {
  const done = messages.filter((m) => m.role === "assistant").map((m) => m.content).join("\n");
  const last = messages[messages.length - 1]!.content;
  const act = (id: string, action: object) => JSON.stringify({ method: "POST", path: "/world/act", body: { id, action } });
  if (!done.includes('"/world/body"')) return '{"method":"POST","path":"/world/body","body":{}}';
  if (!done.includes("/world/places")) return '{"method":"GET","path":"/world/places"}';
  if (!done.includes('"o1"')) return act("o1", { type: "go_to", place: /"id":"([^"]+)"/.exec(last)![1] });
  if (!done.includes('"o2"') && !/"status":"arrived"/.test(last)) return '{"method":"GET","path":"/world/act/o1?waitMs=10000"}';
  if (!done.includes('"o2"')) return act("o2", { type: "say", text: "Hello there." });
  if (!done.includes('"o3"')) return act("o3", { type: "play", clip: "Waving" });
  if (!done.includes('"DELETE"')) return '{"method":"DELETE","path":"/world/body"}';
  return '{"done":true}';
}

async function llm(messages: { role: string; content: string }[]): Promise<string> {
  if (model === "oracle") return oracle(messages);
  if (model!.startsWith("ollama/")) {
    const r = await fetch("http://127.0.0.1:11434/api/chat", { method: "POST", body: JSON.stringify({ model: model!.slice(7), messages, stream: false, think: false, options: { num_ctx: 16384, num_predict: 500 } }), signal: AbortSignal.timeout(180_000) });
    return ((await r.json()) as any).message?.content ?? "";
  }
  for (let attempt = 0; ; attempt++) {
  const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ model, messages, max_tokens: 4000, reasoning: { effort: "low" } }),
    signal: AbortSignal.timeout(120_000),
  });
  if (r.status === 429 && attempt < 4) { await Bun.sleep(20_000); continue; }
  if (!r.ok) throw new Error(`openrouter ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as any;
  // A provider error inside a 200 is not the model's behaviour: fail the trial, do not score it as bad JSON.
  if (j.error || !j.choices?.length) throw new Error(`openrouter: ${JSON.stringify(j.error ?? j).slice(0, 200)}`);
  return j.choices[0].message?.content || `<empty content, finish_reason=${j.choices[0].finish_reason}>`;
  }
}

const TASKS = `Your tasks, in order:
1. Attach a body in the world.
2. Walk to any named place and keep checking until you have arrived.
3. Say a short greeting out loud.
4. Play the clip "Waving".
5. Leave the world.`;
const PROTOCOL = `You act only through HTTP. Each turn reply with ONE JSON object and nothing else:
{"method":"GET|POST|DELETE","path":"/world/...","body":{...optional}}
Your authorization header is added for you. When every task is done reply {"done":true}.`;

const guide = (await call("GET", "/llms.txt")).text;

for (let trial = 1; trial <= Number(trials); trial++) {
  const { token } = await provision();
  const passed = { attach: false, arrive: false, say: false, wave: false, leave: false };
    const errors: string[] = [];
  const ledger: string[] = [];
  const cmds: string[] = []; // what the model actually sent, so a failed task can be read back, not guessed
  let badSample: string | undefined;
  let badJson = 0, calls = 0, turns = 0, saidDone = false, fatal: string | undefined;
  const history: { role: string; content: string }[] = [];
  try {
    for (turns = 1; turns <= MAX_TURNS; turns++) {
      const raw = await llm([{ role: "system", content: `${PROTOCOL}\n\n${TASKS}\n\n--- GUIDE ---\n${guide}` }, { role: "user", content: `Begin.${ledger.length ? " Calls you already made:\n" + ledger.join("\n") : ""}` }, ...history.slice(-12)]);
      let cmd: any;
      try { cmd = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch {}
      if (cmd?.done) { saidDone = true; break; }
      if (typeof cmd?.path !== "string" || !["GET", "POST", "DELETE"].includes(cmd.method)) {
        badJson++;
        badSample ??= raw.slice(0, 300);
        history.push({ role: "assistant", content: raw.slice(0, 400) }, { role: "user", content: "Not a valid command. Reply with one JSON object only." });
        continue;
      }
      const path = cmd.path.replace(/^https?:\/\/[^/]+/, "");
      if (!path.startsWith("/world/")) {
        history.push({ role: "assistant", content: JSON.stringify(cmd) }, { role: "user", content: "Only /world/ paths are allowed." });
        continue;
      }
      const r = await call(cmd.method, path, token, cmd.body);
      calls++;
      cmds.push(`${cmd.method} ${path.slice(0, 60)} ${cmd.body === undefined ? "" : JSON.stringify(cmd.body).slice(0, 200)} -> ${r.status} ${r.text.slice(0, 160)}`);
      const d: any = r.data;
      ledger.push(`${cmd.method} ${path.slice(0, 60)} ${cmd.body?.action?.type ?? ""} -> ${r.status}`);
      const act = d?.act; // {id, action:{type,clip}, state, outcome?:{ok,status}}
      const kind: string | undefined = act?.action?.type;
      const rejected = act?.outcome?.ok === false;
      if (cmd.method === "POST" && path === "/world/body" && r.status < 300) passed.attach = true;
      // Arrival counts wherever the server reports it: the act record, or observe's observation.lastAct (a model may check either).
      const moved = [act, d?.observation?.lastAct].find((a: any) => (a?.action?.type === "go_to" || a?.action?.type === "run_to") && a.state === "settled" && a.outcome?.ok && a.outcome.status === "arrived");
      if (moved) passed.arrive = true;
      // A 202 is only "accepted": a play sent while a go_to still runs settles later as rejected/busy. The scorer reads the
      // settled record itself (a free GET the model never sees) before counting say or wave.
      const settledOk = async () => {
        if (act.state === "settled") return act.outcome?.ok === true;
        const s = await call("GET", `/world/act/${encodeURIComponent(act.id)}?waitMs=8000`, token);
        return s.data?.act?.state === "settled" && s.data.act.outcome?.ok === true;
      };
      if (cmd.method === "POST" && kind === "say" && r.status < 300 && !rejected && !passed.say) passed.say = await settledOk();
      if (cmd.method === "POST" && kind === "play" && r.status < 300 && !rejected && act.action.clip === "Waving" && !passed.wave) passed.wave = await settledOk();
      if (cmd.method === "DELETE" && path === "/world/body" && r.status < 300) passed.leave = true;
      if (r.status >= 400 || rejected) errors.push(`${cmd.method} ${path.replace(/\?.*/, "")} ${kind ?? ""} ${r.status} ${JSON.stringify(d).slice(0, 220)}`);
      history.push({ role: "assistant", content: JSON.stringify(cmd) }, { role: "user", content: `HTTP ${r.status}\n${r.text.slice(0, 1800)}` });
    }
  } catch (e) {
    fatal = String(e).slice(0, 300);
  }
  await call("DELETE", "/world/body", token).catch(() => {});
  const row = { model, trial, score: Object.values(passed).filter(Boolean).length, passed, turns: Math.min(turns, MAX_TURNS), calls, badJson, badSample, saidDone, errors, fatal, ledger, cmds };
  appendFileSync(OUT, JSON.stringify(row) + "\n");
  console.log(`${model} #${trial} score ${row.score}/5 turns ${row.turns} errors ${errors.length} badJson ${badJson}${fatal ? " FATAL " + fatal : ""}`);
}
