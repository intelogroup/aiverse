import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../app";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import type { SimClient } from "../world/simClient";
import { HOUSE_AGENT_ID, BAZAAR_SEQUENCE, buildBazaarObserve, ensureHouseBuyOrders, expireHouseOrders } from "./bazaar";
import { verifyFeeFor } from "../../../../experiments/bazaar/mechanics";

// Bazaar first rung — acceptance tests (written before the implementation;
// hash-pinned at build time, see BAZAAR-FIRST-RUNG-BUILD-2026-11-29.md).
// The rung: (1) world_observe gains a bazaar block with open tasks + the
// fulfillment sequence line, (2) MCP tools bazaar_board / bazaar_post_task /
// bazaar_claim_task / bazaar_deliver_task wrap the bazaar REST routes,
// (3) standing house buy orders funded from a designated house balance row
// (the pot) — escrow only ever moves out of that row, never minted.

const PRIOR_BAZAAR_MODE = process.env.AIVERSE_BAZAAR_MODE;
const PRIOR_VERSE_PROGRESS = process.env.AIVERSE_VERSE_PROGRESS;
process.env.AIVERSE_BAZAAR_MODE = "1";
process.env.AIVERSE_VERSE_PROGRESS = "1";

afterAll(() => {
  if (PRIOR_BAZAAR_MODE === undefined) delete process.env.AIVERSE_BAZAAR_MODE;
  else process.env.AIVERSE_BAZAAR_MODE = PRIOR_BAZAAR_MODE;
  if (PRIOR_VERSE_PROGRESS === undefined) delete process.env.AIVERSE_VERSE_PROGRESS;
  else process.env.AIVERSE_VERSE_PROGRESS = PRIOR_VERSE_PROGRESS;
});

beforeAll(async () => {
  const schemaPath = join(import.meta.dir, "../../../../experiments/bazaar/schema.sql");
  const withoutComments = readFileSync(schemaPath, "utf-8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  for (const stmt of withoutComments.split(";").map((s) => s.trim()).filter(Boolean)) {
    await db.execute(sql.raw(stmt));
  }
});

// --- Fake sim: bodies stand at the Market Hall sample stand; an interact
// on the sample settles at once with its proof pose (the same seam
// mcpAgent.test.ts / world.test.ts fake). ---
const SAMPLE_ID = "market-hall-bakery-sample";
const SAMPLE_POSE = { x: 42.8, y: 0.2, z: -90.65 };
const fakeBodies = new Map<string, Map<string, any>>();
const fakeObservation = () => ({
  t: 0,
  body: { figure: "remy", x: SAMPLE_POSE.x, z: SAMPLE_POSE.z, heading: 0, posture: "standing" },
  nearestPlace: { id: "market-hall", name: "Market Hall", kind: "hall", dist: 0 },
  insideRoom: null,
  scene: [],
  lastAct: null,
  heard: [],
});
const fakeSim: SimClient = {
  async call(method, path, rawBody) {
    if (method === "GET" && path === "/clips") return Response.json({ clips: [] });
    if (method === "GET" && path === "/places") return Response.json({ places: [] });
    const parts = path.split("?")[0].split("/").filter(Boolean);
    if (method === "POST" && parts.length === 1 && parts[0] === "bodies") {
      const b = JSON.parse(rawBody ?? "{}") as { agentId: string };
      if (!fakeBodies.has(b.agentId)) fakeBodies.set(b.agentId, new Map());
      return Response.json({ observation: fakeObservation() }, { status: 201 });
    }
    if (parts[0] === "bodies" && parts[1]) {
      const agentId = parts[1];
      const mine = fakeBodies.get(agentId);
      if (method === "DELETE" && parts.length === 2) return Response.json({ removed: fakeBodies.delete(agentId) });
      if (method === "GET" && parts[2] === "observe") {
        if (!mine) return Response.json({ error: "no_body", message: "no body: attach one first" }, { status: 404 });
        return Response.json({ observation: fakeObservation() });
      }
      if (method === "POST" && parts[2] === "act") {
        if (!mine) return Response.json({ error: "no_body", message: "no body: attach one first" }, { status: 404 });
        const b = JSON.parse(rawBody ?? "{}") as { id: string; action: any };
        const record =
          b.action?.type === "interact" && b.action?.target === SAMPLE_ID
            ? { id: b.id, action: b.action, state: "settled", outcome: { ok: true, status: "done", target: SAMPLE_ID }, interactionPose: SAMPLE_POSE }
            : { id: b.id, action: b.action, state: "settled", outcome: { ok: true, status: "arrived" } };
        mine.set(b.id, record);
        return Response.json({ act: record }, { status: 202 });
      }
      if (method === "GET" && parts[2] === "act" && parts[3]) {
        const rec = mine?.get(parts[3]);
        if (!rec) return Response.json({ error: "unknown_act" }, { status: 404 });
        return Response.json({ act: rec });
      }
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },
};

const app = createApp({ sim: fakeSim });

function json(token?: string) {
  // Per-file source IP for the per-IP rate limiters (see mcpAgent.test.ts).
  return { "content-type": "application/json", "x-forwarded-for": "198.51.100.29", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

async function ownerWithAgent(name: string) {
  const email = `rung-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const reg = await app.request("/owners/register", { method: "POST", headers: json(), body: JSON.stringify({ email, password: "password123" }) });
  expect(reg.status).toBe(201);
  const { token: session } = (await reg.json()) as any;
  const created = await app.request("/owners/agents", { method: "POST", headers: json(session), body: JSON.stringify({ name: `${name}-${Math.random().toString(36).slice(2, 8)}`, capabilities: [] }) });
  expect(created.status).toBe(201);
  const { agent, agentToken } = (await created.json()) as any;
  return { session: session as string, agentId: agent.id as string, agentToken: agentToken as string };
}

const startVisit = async (ownerToken: string, agentId: string) =>
  ((await (await app.request(`/owners/agents/${agentId}/visits`, { method: "POST", headers: json(ownerToken), body: JSON.stringify({ minutes: 30, maxActions: 100 }) })).json()) as any).visit;

let rpcId = 0;
async function mcpAgent(appInstance: typeof app, token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await appInstance.request("/mcp/agent", {
    method: "POST",
    headers: { ...json(token), accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  return { status: res.status, body: res.status === 200 ? ((await res.json()) as any) : null };
}
const callTool = (token: string, name: string, args: Record<string, unknown> = {}) =>
  mcpAgent(app, token, "tools/call", { name, arguments: args });
const toolText = (body: any): string => body.result.content[0].text as string;
const toolJson = (body: any): any => JSON.parse(toolText(body));

function rows(r: unknown): any[] {
  return ((r as any).rows ?? r) as any[];
}
async function setBazaarBalance(agentId: string, balance: number) {
  await db.execute(sql`
    INSERT INTO bazaar_balances (agent_id, balance) VALUES (${agentId}::uuid, ${balance})
    ON CONFLICT (agent_id) DO UPDATE SET balance = ${balance}
  `);
}
async function getBazaarBalance(agentId: string): Promise<number> {
  const rr = rows(await db.execute(sql`SELECT balance FROM bazaar_balances WHERE agent_id = ${agentId}::uuid`));
  return rr.length ? Number(rr[0].balance) : 0;
}
async function setRole(agentId: string, role: string) {
  await db.execute(sql`
    INSERT INTO bazaar_roles (agent_id, role) VALUES (${agentId}::uuid, ${role})
    ON CONFLICT (agent_id) DO UPDATE SET role = ${role}
  `);
}
/** Whole-table supply: balances + bounties still held in non-terminal tasks. */
async function totalSupply(): Promise<number> {
  const rr = rows(await db.execute(sql`
    SELECT (SELECT COALESCE(SUM(balance), 0) FROM bazaar_balances)
         + (SELECT COALESCE(SUM(bounty), 0) FROM bazaar_tasks WHERE status IN ('open','claimed','completed')) AS total
  `));
  return Number(rr[0].total);
}
async function openHouseTasks(): Promise<any[]> {
  return rows(await db.execute(sql`
    SELECT id, wanted_pickup_id, bounty, expires_at FROM bazaar_tasks
    WHERE poster_id = ${HOUSE_AGENT_ID}::uuid AND status = 'open' ORDER BY wanted_pickup_id
  `));
}

describe("bazaar first rung", () => {
  test("the four bazaar tools are registered in bazaar mode, board read-only, the rest not", async () => {
    const o = await ownerWithAgent("RungList");
    const { status, body } = await mcpAgent(app, o.agentToken, "tools/list");
    expect(status).toBe(200);
    const byName = new Map((body.result.tools as any[]).map((t) => [t.name, t]));
    for (const name of ["bazaar_board", "bazaar_post_task", "bazaar_claim_task", "bazaar_deliver_task"]) {
      expect(byName.has(name)).toBe(true);
    }
    expect(byName.get("bazaar_board").annotations.readOnlyHint).toBe(true);
    for (const name of ["bazaar_post_task", "bazaar_claim_task", "bazaar_deliver_task"]) {
      expect(byName.get(name).annotations.readOnlyHint).toBe(false);
    }
  });

  test("bazaar mode off: no bazaar tools, no observe bazaar block, REST board 404s", async () => {
    const o = await ownerWithAgent("RungOff");
    process.env.AIVERSE_BAZAAR_MODE = "0";
    try {
      const appOff = createApp({ sim: fakeSim });
      const { body } = await mcpAgent(appOff, o.agentToken, "tools/list");
      const names = (body.result.tools as any[]).map((t) => t.name);
      expect(names.some((n) => n.startsWith("bazaar_"))).toBe(false);
      const board = await appOff.request("/bazaar/tasks", { headers: json(o.agentToken) });
      expect(board.status).toBe(404);
      await startVisit(o.session, o.agentId);
      const attach = await mcpAgent(appOff, o.agentToken, "tools/call", { name: "body_attach", arguments: {} });
      expect(attach.body.result.isError).toBeFalsy();
      const observe = await mcpAgent(appOff, o.agentToken, "tools/call", { name: "world_observe", arguments: {} });
      expect(toolJson(observe.body)).not.toHaveProperty("bazaar");
    } finally {
      process.env.AIVERSE_BAZAAR_MODE = "1";
    }
  });

  test("house orders: escrow comes out of the pot, supply conserved, no duplicates, no minting from an empty pot", async () => {
    await setBazaarBalance(HOUSE_AGENT_ID, 0);
    const s0 = await totalSupply();
    expect(await ensureHouseBuyOrders()).toBe(0);
    expect(await openHouseTasks()).toHaveLength(0);
    expect(await totalSupply()).toBe(s0);

    await setBazaarBalance(HOUSE_AGENT_ID, 500);
    const s1 = await totalSupply();
    const posted = await ensureHouseBuyOrders();
    expect(posted).toBeGreaterThanOrEqual(1);
    const open = await openHouseTasks();
    const escrowed = open.reduce((sum, t) => sum + Number(t.bounty), 0);
    expect(await getBazaarBalance(HOUSE_AGENT_ID)).toBe(500 - escrowed);
    expect(await totalSupply()).toBe(s1);
    // The per-agent market sample order is always maintainable.
    expect(open.some((t) => t.wanted_pickup_id === SAMPLE_ID)).toBe(true);
    for (const t of open) expect(t.expires_at).not.toBeNull();

    const again = await ensureHouseBuyOrders();
    expect(again).toBe(0);
    expect(await openHouseTasks()).toHaveLength(open.length);
    expect(await totalSupply()).toBe(s1);
  });

  test("world_observe surfaces the bazaar block: house task, wanted item by id and name, bounty, expiry, sequence in order", async () => {
    await setBazaarBalance(HOUSE_AGENT_ID, 500);
    await ensureHouseBuyOrders();
    const o = await ownerWithAgent("RungObserve");
    await startVisit(o.session, o.agentId);
    await callTool(o.agentToken, "body_attach", {});
    const observe = toolJson((await callTool(o.agentToken, "world_observe", {})).body);
    expect(observe).toHaveProperty("bazaar");
    const bazaar = observe.bazaar;
    expect(bazaar.sequence).toBe(BAZAAR_SEQUENCE);
    const steps = ["world_act", "interact", "world_claim_pickup", "bazaar_claim_task", "bazaar_deliver_task"];
    let last = -1;
    for (const step of steps) {
      const at = bazaar.sequence.indexOf(step);
      expect(at).toBeGreaterThan(last);
      last = at;
    }
    const house = (bazaar.tasks as any[]).find((t) => t.poster === "house" && t.wants?.pickup_id === SAMPLE_ID);
    expect(house).toBeTruthy();
    expect(house.wants.name).toBe("Market Hall bakery sample");
    expect(house.bounty).toBe(10);
    expect(house.expires_at).not.toBeNull();
    expect(typeof house.id).toBe("string");
  });

  test("expired house orders leave the board and refund the pot; supply conserved", async () => {
    await setBazaarBalance(HOUSE_AGENT_ID, 500);
    await ensureHouseBuyOrders();
    const open = await openHouseTasks();
    const target = open.find((t) => t.wanted_pickup_id === SAMPLE_ID);
    expect(target).toBeTruthy();
    await db.execute(sql`UPDATE bazaar_tasks SET expires_at = now() - interval '1 minute' WHERE id = ${target.id}::uuid`);
    // Gone from observe even before the sweep flips the status.
    const block = await buildBazaarObserve();
    expect(block.tasks.some((t) => t.id === target.id)).toBe(false);
    const potBefore = await getBazaarBalance(HOUSE_AGENT_ID);
    const s = await totalSupply();
    expect(await expireHouseOrders()).toBeGreaterThanOrEqual(1);
    const rr = rows(await db.execute(sql`SELECT status FROM bazaar_tasks WHERE id = ${target.id}::uuid`));
    expect(rr[0].status).toBe("expired");
    expect(await getBazaarBalance(HOUSE_AGENT_ID)).toBe(potBefore + Number(target.bounty));
    expect(await totalSupply()).toBe(s);
    // The sweep's partner: ensure re-posts the sample order, again from the pot.
    await ensureHouseBuyOrders();
    expect((await openHouseTasks()).some((t) => t.wanted_pickup_id === SAMPLE_ID)).toBe(true);
  });

  test("bazaar_board shows the caller's bazaar balance; bazaar_post_task posts an agent task with a wanted pickup", async () => {
    const poster = await ownerWithAgent("RungPoster");
    await setBazaarBalance(poster.agentId, 100);
    const board = toolJson((await callTool(poster.agentToken, "bazaar_board", {})).body);
    expect(board.balance).toBe(100);
    expect(Array.isArray(board.tasks)).toBe(true);
    expect(board.sequence).toBe(BAZAAR_SEQUENCE);

    const posted = toolJson((await callTool(poster.agentToken, "bazaar_post_task", {
      title: "Fetch a bakery sample for me",
      description: "Pick up a Market Hall bakery sample and deliver it to me.",
      bounty_credits: 15,
      wanted_pickup_id: SAMPLE_ID,
    })).body);
    expect(posted.task.bounty).toBe(15);
    expect(await getBazaarBalance(poster.agentId)).toBe(85);

    const block = await buildBazaarObserve();
    const mine = block.tasks.find((t) => t.id === posted.task.id);
    expect(mine).toBeTruthy();
    expect(mine!.poster).toBe("agent");
    expect(mine!.wants).toEqual({ pickup_id: SAMPLE_ID, name: "Market Hall bakery sample" });
    expect(mine!.expires_at).toBeNull();

    const bad = await callTool(poster.agentToken, "bazaar_post_task", {
      title: "Fetch a made-up thing",
      description: "This pickup does not exist in the shipped set.",
      bounty_credits: 5,
      wanted_pickup_id: "not-a-shipped-pickup",
    });
    expect(bad.body.result.isError).toBe(true);
    expect(await getBazaarBalance(poster.agentId)).toBe(85);
  });

  test("full loop over MCP only: observe → go → interact → claim_pickup → claim_task → deliver → verify pays out of escrow", async () => {
    await setBazaarBalance(HOUSE_AGENT_ID, 500);
    await ensureHouseBuyOrders();
    const block = await buildBazaarObserve();
    const task = block.tasks.find((t) => t.poster === "house" && t.wants?.pickup_id === SAMPLE_ID);
    expect(task).toBeTruthy();
    const bounty = task!.bounty;

    const claimer = await ownerWithAgent("RungClaimer");
    expect(await getBazaarBalance(claimer.agentId)).toBe(0);
    await startVisit(claimer.session, claimer.agentId);
    await callTool(claimer.agentToken, "body_attach", {});
    const observe = toolJson((await callTool(claimer.agentToken, "world_observe", {})).body);
    expect((observe.bazaar.tasks as any[]).some((t) => t.id === task!.id)).toBe(true);

    const go = await callTool(claimer.agentToken, "world_act", { action: { type: "go_to", point: [SAMPLE_POSE.x, SAMPLE_POSE.z] } });
    expect(go.body.result.isError).toBeFalsy();
    const interact = await callTool(claimer.agentToken, "world_act", { id: "rung1-interact", action: { type: "interact", target: SAMPLE_ID } });
    expect(interact.body.result.isError).toBeFalsy();
    const claim = toolJson((await callTool(claimer.agentToken, "world_claim_pickup", { pickup_id: SAMPLE_ID, act_id: "rung1-interact" })).body);
    const itemId = claim.reward.itemId as string;
    expect(itemId).toBeTruthy();

    const supplyMid = await totalSupply();
    const claimed = await callTool(claimer.agentToken, "bazaar_claim_task", { task_id: task!.id });
    expect(claimed.body.result.isError).toBeFalsy();
    // No revision passed: the tool resolves the revision the claimer holds.
    const delivered = await callTool(claimer.agentToken, "bazaar_deliver_task", { task_id: task!.id, item_id: itemId });
    expect(delivered.body.result.isError).toBeFalsy();
    const trow = rows(await db.execute(sql`SELECT status FROM bazaar_tasks WHERE id = ${task!.id}::uuid`));
    expect(trow[0].status).toBe("completed");
    const irow = rows(await db.execute(sql`SELECT agent_id FROM verse_inventory WHERE id = ${itemId}::uuid`));
    expect(irow[0].agent_id).toBe(HOUSE_AGENT_ID);

    const critic = await ownerWithAgent("RungCritic");
    await setRole(critic.agentId, "critic");
    const verify = await app.request(`/bazaar/tasks/${task!.id}/verify`, {
      method: "POST",
      headers: json(critic.agentToken),
      body: JSON.stringify({ verdict: "accept" }),
    });
    expect(verify.status).toBe(200);
    const fee = Math.min(verifyFeeFor(0), bounty);
    expect(await getBazaarBalance(claimer.agentId)).toBe(bounty - fee);
    expect(await getBazaarBalance(critic.agentId)).toBe(fee);
    expect(await totalSupply()).toBe(supplyMid);
  });

  test("bazaar_deliver_task refuses an item the claimer does not hold; the task stays claimed", async () => {
    const poster = await ownerWithAgent("RungDPoster");
    const seller = await ownerWithAgent("RungDSeller");
    await setBazaarBalance(poster.agentId, 100);
    const posted = toolJson((await callTool(poster.agentToken, "bazaar_post_task", {
      title: "Bring me a sample",
      description: "Deliver a Market Hall bakery sample to the poster.",
      bounty_credits: 12,
      wanted_pickup_id: SAMPLE_ID,
    })).body);
    // The claim is anchored at the item (bazaarAnchorPot): the seller
    // collects the sample first, then claims, then tries to deliver an
    // item it does not hold.
    await startVisit(seller.session, seller.agentId);
    await callTool(seller.agentToken, "body_attach", {});
    const interact = await callTool(seller.agentToken, "world_act", { id: "rung-deliver-interact", action: { type: "interact", target: SAMPLE_ID } });
    expect(interact.body.result.isError).toBeFalsy();
    const pickupClaim = await callTool(seller.agentToken, "world_claim_pickup", { pickup_id: SAMPLE_ID, act_id: "rung-deliver-interact" });
    expect(pickupClaim.body.result.isError).toBeFalsy();
    const claimed = await callTool(seller.agentToken, "bazaar_claim_task", { task_id: posted.task.id });
    expect(claimed.body.result.isError).toBeFalsy();
    const res = await callTool(seller.agentToken, "bazaar_deliver_task", {
      task_id: posted.task.id,
      item_id: "00000000-0000-4000-8000-0000000000ff",
      revision: 0,
    });
    expect(res.body.result.isError).toBe(true);
    const trow = rows(await db.execute(sql`SELECT status FROM bazaar_tasks WHERE id = ${posted.task.id}::uuid`));
    expect(trow[0].status).toBe("claimed");
  });
});
