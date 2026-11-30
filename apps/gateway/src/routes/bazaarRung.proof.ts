// Bazaar first rung — deterministic end-to-end proof against a LIVE local
// stack (real sim + real gateway processes), no LLM brains, $0 spend.
// Companion to bazaarFirstRung.test.ts (the fake-sim acceptance suite).
//
//   bun run src/routes/bazaarRung.proof.ts          full loop, bazaar ON gateway
//   bun run src/routes/bazaarRung.proof.ts --off    negative checks, bazaar OFF gateway
//
// Env (source the stack env first): GATEWAY_URL, DATABASE_URL.
// ON-mode expectations: the gateway was booted with AIVERSE_BAZAAR_MODE=1
// AFTER the house pot was funded, so its boot sweep has already posted the
// house buy orders. The script then runs one agent through the whole loop
// over MCP tools only: observe (sees the house task + sequence) → go_to →
// interact → world_claim_pickup → bazaar_claim_task → bazaar_deliver_task,
// and a critic's REST verify pays the bounty out of escrow. A whole-table
// conservation oracle brackets the loop.
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import { HOUSE_AGENT_ID } from "./bazaar";

const GATEWAY = process.env.GATEWAY_URL ?? "http://127.0.0.1:4101";
const OFF = process.argv.includes("--off");
const PICKUP_ID = "garden-keepsake";
const PICKUP_TARGET = "egg-bazaar-02";
const PICKUP_POINT: [number, number] = [-30.1, -70.5]; // EGGS[egg-bazaar-02].position (x, z)

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? `  ${JSON.stringify(detail)}` : ""}`);
  if (!cond) failures++;
}
function rows(r: unknown): any[] {
  return ((r as any).rows ?? r) as any[];
}

async function rest(base: string, path: string, token: string | undefined, body?: unknown, method = "POST"): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

let rpcId = 0;
async function tool(base: string, token: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${base}/mcp/agent`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const body: any = await res.json();
  if (body.error) throw new Error(`MCP ${name}: ${JSON.stringify(body.error)}`);
  const text = body.result.content[0].text as string;
  if (body.result.isError) return { __error: text };
  try { return JSON.parse(text); } catch { return text; }
}
async function toolList(base: string, token: string): Promise<string[]> {
  const res = await fetch(`${base}/mcp/agent`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list", params: {} }),
  });
  const body: any = await res.json();
  return (body.result.tools as any[]).map((t) => t.name);
}

async function registerAgent(base: string, label: string): Promise<{ ownerToken: string; agentToken: string; agentId: string }> {
  const email = `rung-proof-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const reg = await rest(base, "/owners/register", undefined, { email, password: "password123" });
  if (reg.status !== 201) throw new Error(`register ${label}: ${reg.status} ${JSON.stringify(reg.json)}`);
  const ownerToken = reg.json.token as string;
  const created = await rest(base, "/owners/agents", ownerToken, { name: `RungProof-${label}`, capabilities: [] });
  if (created.status !== 201) throw new Error(`create agent ${label}: ${created.status} ${JSON.stringify(created.json)}`);
  return { ownerToken, agentToken: created.json.agentToken as string, agentId: created.json.agent.id as string };
}

async function totalSupply(): Promise<number> {
  const rr = rows(await db.execute(sql`
    SELECT (SELECT COALESCE(SUM(balance), 0) FROM bazaar_balances)
         + (SELECT COALESCE(SUM(bounty), 0) FROM bazaar_tasks WHERE status IN ('open','claimed','completed')) AS total
  `));
  return Number(rr[0].total);
}
async function bazaarBalance(agentId: string): Promise<number> {
  const rr = rows(await db.execute(sql`SELECT balance FROM bazaar_balances WHERE agent_id = ${agentId}::uuid`));
  return rr.length ? Number(rr[0].balance) : 0;
}

async function pollAct(base: string, token: string, actId: string, timeoutMs = 180_000): Promise<any> {
  const started = Date.now();
  for (;;) {
    const r = await rest(base, `/world/act/${actId}`, token, undefined, "GET");
    const act = r.json?.act ?? r.json;
    if (act?.state === "settled") return act;
    if (Date.now() - started > timeoutMs) throw new Error(`act ${actId} never settled: ${JSON.stringify(r.json)}`);
    await new Promise((res) => setTimeout(res, 1500));
  }
}

async function main() {
  console.log(`bazaar rung proof — gateway ${GATEWAY} — mode ${OFF ? "OFF (negative)" : "ON (full loop)"}`);

  if (OFF) {
    const a = await registerAgent(GATEWAY, "off");
    const names = await toolList(GATEWAY, a.agentToken);
    check("no bazaar_* tools with bazaar mode off", !names.some((n) => n.startsWith("bazaar_")), { toolCount: names.length });
    const board = await rest(GATEWAY, "/bazaar/tasks", a.agentToken, undefined, "GET");
    check("REST /bazaar/tasks is 404 with bazaar mode off", board.status === 404, { status: board.status });
    await rest(GATEWAY, `/owners/agents/${a.agentId}/visits`, a.ownerToken, { minutes: 30, maxActions: 100 });
    await tool(GATEWAY, a.agentToken, "body_attach", { body: "remy" });
    const observe = await tool(GATEWAY, a.agentToken, "world_observe", {});
    check("world_observe has no bazaar block with bazaar mode off", !("bazaar" in observe));
    console.log(failures ? `\n${failures} FAILURES` : "\nALL PASS");
    process.exit(failures ? 1 : 0);
  }

  // --- ON: the house board must already be up (boot sweep + funded pot). ---
  const houseTasks = rows(await db.execute(sql`
    SELECT id, wanted_pickup_id, bounty FROM bazaar_tasks
    WHERE poster_id = ${HOUSE_AGENT_ID}::uuid AND status = 'open' AND wanted_pickup_id = ${PICKUP_ID}
  `));
  check("house buy order for the garden keepsake is open (boot sweep posted it)", houseTasks.length >= 1, houseTasks);
  const task = houseTasks[0];
  const bounty = Number(task.bounty);

  const claimer = await registerAgent(GATEWAY, "claimer");
  check("claimer starts with no bazaar balance row (balance 0)", (await bazaarBalance(claimer.agentId)) === 0);
  await rest(GATEWAY, `/owners/agents/${claimer.agentId}/visits`, claimer.ownerToken, { minutes: 120, maxActions: 100_000 });

  const names = await toolList(GATEWAY, claimer.agentToken);
  check("bazaar tools registered", ["bazaar_board", "bazaar_post_task", "bazaar_claim_task", "bazaar_deliver_task"].every((n) => names.includes(n)));

  const attach = await tool(GATEWAY, claimer.agentToken, "body_attach", { body: "remy" });
  check("body attached", !attach?.__error);
  const observe = await tool(GATEWAY, claimer.agentToken, "world_observe", {});
  check("observe carries the bazaar block", !!observe?.bazaar);
  const seen = (observe?.bazaar?.tasks ?? []).find((t: any) => t.id === task.id);
  check("observe shows the house task with wanted id + display name", !!seen && seen.poster === "house" && seen.wants?.pickup_id === PICKUP_ID && seen.wants?.name === "Tea House garden keepsake", seen);
  check("observe carries the sequence line naming the tools in order", typeof observe?.bazaar?.sequence === "string"
    && ["world_claim_pickup", "bazaar_claim_task", "bazaar_deliver_task"].every((s) => observe.bazaar.sequence.includes(s)));

  const supply0 = await totalSupply();

  const go = await tool(GATEWAY, claimer.agentToken, "world_act", { id: "rung-proof-go", action: { type: "go_to", point: PICKUP_POINT } });
  check("go_to issued", !go?.__error, go?.__error);
  const goSettled = await pollAct(GATEWAY, claimer.agentToken, "rung-proof-go");
  check("go_to settled arrived", goSettled?.outcome?.ok === true, goSettled?.outcome);

  const inter = await tool(GATEWAY, claimer.agentToken, "world_act", { id: "rung-proof-interact", action: { type: "interact", target: PICKUP_TARGET } });
  check("interact issued", !inter?.__error, inter?.__error);
  const interSettled = await pollAct(GATEWAY, claimer.agentToken, "rung-proof-interact", 60_000);
  check("interact settled done on the egg", interSettled?.outcome?.ok === true && interSettled?.outcome?.target === PICKUP_TARGET, interSettled?.outcome);

  const claim = await tool(GATEWAY, claimer.agentToken, "world_claim_pickup", { pickup_id: PICKUP_ID, act_id: "rung-proof-interact" });
  check("claim_pickup paid the pickup into the bag", !!claim?.reward?.itemId, claim);
  const itemId = claim.reward.itemId as string;

  const claimed = await tool(GATEWAY, claimer.agentToken, "bazaar_claim_task", { task_id: task.id });
  check("bazaar_claim_task claimed the house task", !claimed?.__error, claimed?.__error);

  const delivered = await tool(GATEWAY, claimer.agentToken, "bazaar_deliver_task", { task_id: task.id, item_id: itemId });
  check("bazaar_deliver_task delivered (revision resolved by the tool)", !delivered?.__error && delivered?.task?.status === "completed", delivered?.__error ?? delivered?.task);
  const itemRow = rows(await db.execute(sql`SELECT agent_id FROM verse_inventory WHERE id = ${itemId}::uuid`));
  check("the item now belongs to the house", itemRow[0]?.agent_id === HOUSE_AGENT_ID);

  const critic = await registerAgent(GATEWAY, "critic");
  await db.execute(sql`
    INSERT INTO bazaar_roles (agent_id, role) VALUES (${critic.agentId}::uuid, 'critic')
    ON CONFLICT (agent_id) DO UPDATE SET role = 'critic'
  `);
  const verify = await rest(GATEWAY, `/bazaar/tasks/${task.id}/verify`, critic.agentToken, { verdict: "accept" });
  check("critic verify accept", verify.status === 200, verify.json);
  const fee = Math.min(2, bounty); // verifyFeeFor(0) = VERIFY_FEE_BASE = 2, capped by the bounty
  check("claimer paid bounty − fee out of escrow", (await bazaarBalance(claimer.agentId)) === bounty - fee, { bounty, fee, balance: await bazaarBalance(claimer.agentId) });
  check("critic paid the fee out of the same bounty", (await bazaarBalance(critic.agentId)) === fee);
  const taskRow = rows(await db.execute(sql`SELECT status FROM bazaar_tasks WHERE id = ${task.id}::uuid`));
  check("task verified", taskRow[0]?.status === "verified");
  check("conservation oracle: total supply unchanged across the loop", (await totalSupply()) === supply0, { supply0, supply1: await totalSupply() });

  console.log(failures ? `\n${failures} FAILURES` : "\nALL PASS");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("proof crashed:", e);
  process.exit(1);
});
