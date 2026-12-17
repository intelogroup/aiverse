// Concurrency checks on lifecycle transitions against a LOCAL gateway: no 5xx, and exactly one winner where there is one prize.
import { generateKeyPairSync } from "node:crypto";

const GW = process.env.GW ?? "http://localhost:4310";
if (!/^http:\/\/(localhost|127\.0\.0\.1):/.test(GW)) throw new Error("local gateway only");
const run = Math.random().toString(36).slice(2, 8);
let n = 0;

async function call(method: string, path: string, token?: string, body?: unknown) {
  n++;
  const res = await fetch(GW + path, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}
const password = "password123";
const email = () => `race-${run}-${++n}@example.test`;
const owner = async () => (await call("POST", "/owners/register", undefined, { email: email(), password })).data.token as string;
const agent = async (o: string) => (await call("POST", "/owners/agents", o, { name: `race-${run}-${++n}` })).data;

let failed = 0;
function check(name: string, statuses: number[], ok: boolean) {
  const clean = ok && statuses.every((s) => s < 500);
  if (!clean) failed++;
  const tally = statuses.reduce<Record<number, number>>((t, s) => ((t[s] = (t[s] ?? 0) + 1), t), {});
  console.log(`${clean ? "PASS" : "FAIL"} ${name} ${JSON.stringify(tally)}`);
}
const many = <T>(k: number, f: (i: number) => Promise<T>) => Promise.all(Array.from({ length: k }, (_, i) => f(i)));
const count = (rs: { status: number }[], ...want: number[]) => rs.filter((r) => want.includes(r.status)).length;
const codes = (rs: { status: number }[]) => rs.map((r) => r.status);

{
  const e = email();
  const rs = await many(8, () => call("POST", "/owners/register", undefined, { email: e, password }));
  check("register same email: one account", codes(rs), count(rs, 201) === 1);
}
{
  const x = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x;
  const reg = await call("POST", "/agents/register", undefined, { name: `race-self-${run}`, publicKey: x });
  const owners = await many(5, () => owner());
  const rs = await many(5, (i) => call("POST", "/owners/agents/claim", owners[i], { claimCode: reg.data.claimCode }));
  check("claim one code by 5 owners: one winner", codes(rs), count(rs, 200, 201) === 1);
}
{
  const x = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x;
  const rs = await many(6, (i) => call("POST", "/agents/register", undefined, { name: `race-key-${run}-${i}`, publicKey: x }));
  check("self-register same public key: one agent", codes(rs), count(rs, 201) === 1);
}
{
  const o = await owner();
  const rs = await many(25, () => call("POST", "/owners/agents", o, { name: `race-cap-${run}-${++n}` }));
  const list = await call("GET", "/owners/agents", o);
  const made = count(rs, 201);
  check(`25 parallel creates stay consistent (made ${made}, listed ${list.data.agents.length})`, codes(rs), made === list.data.agents.length && made === 25);
}
{
  const o = await owner();
  const name = `race-same-${run}`;
  const rs = await many(6, () => call("POST", "/owners/agents", o, { name }));
  check(`same agent name in parallel (made ${count(rs, 201)})`, codes(rs), count(rs, 201) >= 1);
}
for (let round = 0; round < 5; round++) {
  const o = await owner();
  const a = await agent(o);
  const P = `/owners/agents/${a.agent.id}`;
  await call("POST", `${P}/pause`, o);
  const rs = await Promise.all([call("POST", `${P}/kill`, o), call("POST", `${P}/resume`, o), call("POST", `${P}/pause`, o), call("POST", `${P}/rotate-token`, o)]);
  const list = await call("GET", "/owners/agents", o);
  const row = list.data.agents[0];
  const auth = await call("GET", "/mandate", rs[3].data?.agentToken ?? a.agentToken);
  check(`kill vs resume/pause/rotate #${round} (status ${row.status}, token ${auth.status})`, codes(rs), auth.status === 401);
}
{
  const o = await owner();
  const a = await agent(o);
  const rs = await many(5, () => call("DELETE", `/owners/agents/${a.agent.id}`, o));
  check("delete one agent 5 times in parallel", codes(rs), count(rs, 200) >= 1);
}
{
  const o = await owner();
  const a = await agent(o);
  const rs = await many(5, () => call("POST", `/owners/agents/${a.agent.id}/visits`, o, { minutes: 15, maxActions: 20 }));
  check("start 5 visits in parallel: one active", codes(rs), count(rs, 201) === 1);
}
{
  const o = await owner();
  await agent(o);
  const rs = await many(5, () => call("DELETE", "/owners/me", o, { password }));
  check("delete account 5 times in parallel", codes(rs), count(rs, 200) >= 1);
}
for (let round = 0; round < 5; round++) {
  const o = await owner();
  const [del, ...made] = await Promise.all([call("DELETE", "/owners/me", o, { password }), ...Array.from({ length: 3 }, () => call("POST", "/owners/agents", o, { name: `race-orphan-${run}-${++n}` }))]);
  const live = await many(made.length, async (i) => (made[i].status === 201 ? (await call("GET", "/mandate", made[i].data.agentToken)).status : 401));
  check(`create agent while deleting account #${round}: no live orphan (tokens ${live.join(",")})`, codes([del, ...made]), del.status === 200 && live.every((s) => s === 401));
}

{
  const o = await owner();
  for (let i = 0; i < 98; i += 14) await many(14, () => agent(o));
  const have = (await call("GET", "/owners/agents", o)).data.agents.length;
  const rs = await many(10, () => call("POST", "/owners/agents", o, { name: `race-edge-${run}-${++n}` }));
  const total = (await call("GET", "/owners/agents", o)).data.agents.length;
  check(`100-agent cap with 10 parallel creates at ${have} (ended at ${total})`, codes(rs), total <= 100);
}

console.log(failed ? `FAILED ${failed}` : "ALL PASS");
process.exit(failed ? 1 : 0);
