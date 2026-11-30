import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MARKET_HALL_SAMPLE } from "@aiverse/shared/marketHall";
import { createApp } from "../app";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import type { SimClient } from "../world/simClient";
import { HOUSE_AGENT_ID, HOUSE_POT_SEED, ensureHouseBuyOrders, ensureHousePot, expireHouseOrders } from "./bazaar";

// Bazaar anchor + house pot — acceptance tests (written before the
// implementation; hash-pinned at build time).
//
// ANCHOR (E1's lesson, EXP-E1-live-bazaar-2026-11-29.md): live brains
// claimed house tasks 3–5× each from the board at spawn and completed
// zero — claims are free and read as progress. The rung's sequence is
// now enforced server-side: claiming a task that names a wanted pickup
// requires a settled pickup claim on that pickup (the claimer actually
// collected the item), and an agent may hold ONE active task claim.
//
// POT (E1's setup gap): on a fresh DB the house pot row did not exist,
// so the boot sweep posted no orders until a human funded it by hand.
// At bazaar boot a MISSING house row is now created with the standing
// 500 seed as an explicit, event-logged operator capitalization —
// never a top-up, never a silent mint: an existing row (even at 0) is
// left exactly as the operator set it.

const PRIOR_BAZAAR_MODE = process.env.AIVERSE_BAZAAR_MODE;
const PRIOR_VERSE_PROGRESS = process.env.AIVERSE_VERSE_PROGRESS;
process.env.AIVERSE_BAZAAR_MODE = "1";
process.env.AIVERSE_VERSE_PROGRESS = "1";

afterAll(async () => {
  // Leave the shared board as we found it: force-expire any house orders
  // this file posted (the expiry path refunds their escrow to the pot),
  // so test files running after this one see a clean board.
  await db.execute(sql`UPDATE bazaar_tasks SET expires_at = now() - interval '1 minute' WHERE poster_id = ${HOUSE_AGENT_ID}::uuid AND status = 'open'`);
  await expireHouseOrders();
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

const SAMPLE_ID = MARKET_HALL_SAMPLE.id;
const SAMPLE_POSE = { x: MARKET_HALL_SAMPLE.stand[0], y: MARKET_HALL_SAMPLE.floorY, z: MARKET_HALL_SAMPLE.stand[1] };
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
    const parts = path.split("?")[0].split("/").filter(Boolean);
    if (method === "POST" && parts.length === 1 && parts[0] === "bodies") {
      const b = JSON.parse(rawBody ?? "{}") as { agentId: string };
      if (!fakeBodies.has(b.agentId)) fakeBodies.set(b.agentId, new Map());
      return Response.json({ observation: fakeObservation() }, { status: 201 });
    }
    if (parts[0] === "bodies" && parts[1]) {
      const mine = fakeBodies.get(parts[1]);
      if (!mine) return Response.json({ error: "no_body", message: "no body: attach one first" }, { status: 404 });
      if (method === "GET" && parts[2] === "observe") return Response.json({ observation: fakeObservation() });
      if (method === "POST" && parts[2] === "act") {
        const b = JSON.parse(rawBody ?? "{}") as { id: string; action: any };
        const record =
          b.action?.type === "interact" && b.action?.target === SAMPLE_ID
            ? { id: b.id, action: b.action, state: "settled", outcome: { ok: true, status: "done", target: SAMPLE_ID }, interactionPose: SAMPLE_POSE }
            : { id: b.id, action: b.action, state: "settled", outcome: { ok: true, status: "arrived" } };
        mine.set(b.id, record);
        return Response.json({ act: record }, { status: 202 });
      }
      if (method === "GET" && parts[2] === "act" && parts[3]) {
        const rec = mine.get(parts[3]);
        if (!rec) return Response.json({ error: "unknown_act" }, { status: 404 });
        return Response.json({ act: rec });
      }
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },
};

const app = createApp({ sim: fakeSim });

function json(token?: string) {
  return { "content-type": "application/json", "x-forwarded-for": "198.51.100.34", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

async function ownerWithAgent(name: string) {
  const email = `anchor-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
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
async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.request("/mcp/agent", {
    method: "POST",
    headers: { ...json(token), accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const { result } = (await res.json()) as any;
  return { isError: result.isError ?? false, text: result.content[0].text as string, data: JSON.parse(result.content[0].text) };
}

function rows(r: unknown): any[] {
  return ((r as any).rows ?? r) as any[];
}
async function setBazaarBalance(agentId: string, balance: number) {
  await db.execute(sql`
    INSERT INTO bazaar_balances (agent_id, balance) VALUES (${agentId}::uuid, ${balance})
    ON CONFLICT (agent_id) DO UPDATE SET balance = ${balance}
  `);
}
async function getBazaarBalance(agentId: string): Promise<number | null> {
  const rr = rows(await db.execute(sql`SELECT balance FROM bazaar_balances WHERE agent_id = ${agentId}::uuid`));
  return rr.length ? Number(rr[0].balance) : null;
}
async function totalSupply(): Promise<number> {
  const rr = rows(await db.execute(sql`
    SELECT (SELECT COALESCE(SUM(balance), 0) FROM bazaar_balances)
         + (SELECT COALESCE(SUM(bounty), 0) FROM bazaar_tasks WHERE status IN ('open','claimed','completed')) AS total
  `));
  return Number(rr[0].total);
}
async function taskStatus(id: string): Promise<string> {
  const rr = rows(await db.execute(sql`SELECT status FROM bazaar_tasks WHERE id = ${id}::uuid`));
  return rr[0].status;
}

/** Run the real collection flow: attach, interact the sample, claim the pickup. */
async function collectSample(o: { session: string; agentId: string; agentToken: string }, actId: string) {
  await startVisit(o.session, o.agentId);
  const attach = await callTool(o.agentToken, "body_attach", {});
  expect(attach.isError).toBe(false);
  const act = await callTool(o.agentToken, "world_act", { id: actId, action: { type: "interact", target: SAMPLE_ID } });
  expect(act.isError).toBe(false);
  const claim = await callTool(o.agentToken, "world_claim_pickup", { pickup_id: SAMPLE_ID, act_id: actId });
  expect(claim.isError).toBe(false);
  return claim.data.reward.itemId as string;
}

async function postWantedTask(poster: { agentToken: string }, bounty: number) {
  const posted = await callTool(poster.agentToken, "bazaar_post_task", {
    title: "Bring me a bakery sample",
    description: "Collect a Market Hall bakery sample and deliver it to me.",
    bounty_credits: bounty,
    wanted_pickup_id: SAMPLE_ID,
  });
  expect(posted.isError).toBe(false);
  return posted.data.task as any;
}

describe("bazaar claim anchor", () => {
  test("claiming a wanted-pickup task without collecting the item first -> refused, task stays open", async () => {
    const poster = await ownerWithAgent("AnchorPoster");
    await setBazaarBalance(poster.agentId, 100);
    const task = await postWantedTask(poster, 15);

    const claimer = await ownerWithAgent("AnchorEager");
    const res = await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: json(claimer.agentToken) });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toContain("world_claim_pickup");
    expect(await taskStatus(task.id)).toBe("open");

    const viaTool = await callTool(claimer.agentToken, "bazaar_claim_task", { task_id: task.id });
    expect(viaTool.isError).toBe(true);
    expect(await taskStatus(task.id)).toBe("open");
  });

  test("after collecting the item, the same claim succeeds", async () => {
    const poster = await ownerWithAgent("AnchorPoster2");
    await setBazaarBalance(poster.agentId, 100);
    const task = await postWantedTask(poster, 15);

    const claimer = await ownerWithAgent("AnchorCollector");
    await collectSample(claimer, "anchor-collect-1");
    const res = await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: json(claimer.agentToken) });
    expect(res.status).toBe(200);
    expect(await taskStatus(task.id)).toBe("claimed");
  });

  test("one active claim per agent: a second claim is refused while the first is open", async () => {
    const poster = await ownerWithAgent("AnchorPoster3");
    await setBazaarBalance(poster.agentId, 200);
    const t1 = await postWantedTask(poster, 10);
    const t2 = await postWantedTask(poster, 10);

    const claimer = await ownerWithAgent("AnchorSingle");
    await collectSample(claimer, "anchor-collect-2");
    const first = await app.request(`/bazaar/tasks/${t1.id}/claim`, { method: "POST", headers: json(claimer.agentToken) });
    expect(first.status).toBe(200);
    const second = await app.request(`/bazaar/tasks/${t2.id}/claim`, { method: "POST", headers: json(claimer.agentToken) });
    expect(second.status).toBe(409);
    expect(((await second.json()) as any).error).toContain("1 active");
    expect(await taskStatus(t2.id)).toBe("open");
  });

  test("a task with no wanted pickup keeps the old behavior: claimable without collecting anything", async () => {
    const poster = await ownerWithAgent("AnchorPoster4");
    await setBazaarBalance(poster.agentId, 100);
    const posted = await callTool(poster.agentToken, "bazaar_post_task", {
      title: "Tell me a story",
      description: "A prose bounty with no collectible attached to it.",
      bounty_credits: 10,
    });
    expect(posted.isError).toBe(false);
    const claimer = await ownerWithAgent("AnchorFree");
    const res = await app.request(`/bazaar/tasks/${posted.data.task.id}/claim`, { method: "POST", headers: json(claimer.agentToken) });
    expect(res.status).toBe(200);
  });
});

describe("house pot capitalization at boot", () => {
  test("a missing house row is seeded with exactly the standing pot, once, with an audit event", async () => {
    await db.execute(sql`DELETE FROM bazaar_tasks WHERE poster_id = ${HOUSE_AGENT_ID}::uuid AND status IN ('open','claimed','completed')`);
    await db.execute(sql`DELETE FROM bazaar_balances WHERE agent_id = ${HOUSE_AGENT_ID}::uuid`);
    expect(await getBazaarBalance(HOUSE_AGENT_ID)).toBeNull();
    const s0 = await totalSupply();

    expect(await ensureHousePot()).toBe(true);
    expect(await getBazaarBalance(HOUSE_AGENT_ID)).toBe(HOUSE_POT_SEED);
    expect(HOUSE_POT_SEED).toBe(500);
    expect(await totalSupply()).toBe(s0 + HOUSE_POT_SEED);
    const ev = rows(await db.execute(sql`
      SELECT amount, detail FROM bazaar_events WHERE kind = 'capitalize' AND actor_id = ${HOUSE_AGENT_ID}::uuid
    `));
    expect(ev.length).toBeGreaterThanOrEqual(1);
    expect(Number(ev[ev.length - 1].amount)).toBe(HOUSE_POT_SEED);

    // Once only: an existing row is never topped up by the boot pass.
    await setBazaarBalance(HOUSE_AGENT_ID, 123);
    expect(await ensureHousePot()).toBe(false);
    expect(await getBazaarBalance(HOUSE_AGENT_ID)).toBe(123);
    expect(await totalSupply()).toBe(s0 + 123);
  });

  test("an existing zero row is the operator's word: no capitalization, no orders", async () => {
    await db.execute(sql`DELETE FROM bazaar_tasks WHERE poster_id = ${HOUSE_AGENT_ID}::uuid AND status IN ('open','claimed','completed')`);
    await setBazaarBalance(HOUSE_AGENT_ID, 0);
    const s0 = await totalSupply();
    expect(await ensureHouseBuyOrders()).toBe(0);
    expect(await getBazaarBalance(HOUSE_AGENT_ID)).toBe(0);
    expect(await totalSupply()).toBe(s0);
  });

  test("boot flow on a fresh pot: capitalize, then orders post out of it, supply conserved", async () => {
    await db.execute(sql`DELETE FROM bazaar_tasks WHERE poster_id = ${HOUSE_AGENT_ID}::uuid AND status IN ('open','claimed','completed')`);
    await db.execute(sql`DELETE FROM bazaar_balances WHERE agent_id = ${HOUSE_AGENT_ID}::uuid`);
    const s0 = await totalSupply();
    const posted = await ensureHouseBuyOrders();
    expect(posted).toBeGreaterThanOrEqual(1);
    // Supply grew by exactly the seed — escrow only moved money around.
    expect(await totalSupply()).toBe(s0 + HOUSE_POT_SEED);
    const pot = await getBazaarBalance(HOUSE_AGENT_ID);
    expect(pot).not.toBeNull();
    expect(pot!).toBeLessThan(HOUSE_POT_SEED);
  });
});
