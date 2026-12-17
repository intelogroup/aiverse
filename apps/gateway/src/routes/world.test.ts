import { STALL_CONSUMABLES } from "@aiverse/world-sim/stallConsumables";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { MARKET_HALL_SAMPLE } from "@aiverse/shared/marketHall";
import { agentVisits, agents, eggCashBounties, eggHuntWins, owners, versePickupClaims } from "@aiverse/shared/schema";
import { loadVerseSim } from "@aiverse/world-sim/node/loadWorld";
import { WorldService } from "@aiverse/world-sim/worldService";
import { createSimServer } from "@aiverse/sim/server";
import { createApp } from "../app";
import { db } from "../db/client";
import { websocket } from "../ws/gateway";
import { consoleConnections } from "../ws/connections";
import { NARRATION_BURST, NARRATION_MAX_CHARS } from "./worldNarration";
import { httpSimClient } from "../world/simClient";
import type { LookClient, LookOutcome } from "../world/lookClient";
import { redis } from "../redis/client";
import { sweepVisits } from "../jobs/visits";
import { clearPresence } from "../presence";
import { mintMcpOAuthToken } from "../testUtils/mcpOAuth";
import { mockCashPaypal, runPaypalSdkProbe } from "../testUtils/cashPaypal";
import { resetHuntRuntimeForTests } from "../hunt";
import { signOwnerSession } from "../auth/session";

// The M4 gate, end to end with no browser: real gateway app (real auth, owners, visits, Postgres) -> production HTTP sim client ->
// real sim server -> real world (City 3 collision + navmesh). The sim is ticked by hand so the walk is fast and deterministic.
const SECRET = "x".repeat(48);
const ASSETS = new URL("../../../console/public/assets/", import.meta.url).pathname;
const hunt = {
  id: `test-tea-${crypto.randomUUID()}`, clue: "Look beside the Tea House.",
  eggId: "egg-bazaar-02", payload: "The brass compass is yours.", credits: 10,
};
// The look service behind POST /world/see, faked at the client seam: records what the gateway asked for and answers a
// canned frame (or a failure, when lookMode flips) — the real service is a Chromium process, not a test dependency.
let lookMode: "ok" | "down" = "ok";
// While set, a capture waits on it: lets a test hold a photo mid-render.
let lookGate: Promise<void> | null = null;
let openGate: () => void = () => {};
const lookCalls: { agentId: string; position: [number, number, number]; headingDeg: number; gaze?: { yawDeg: number; pitchDeg: number } }[] = [];
const fakeLook: LookClient = {
  async look(agentId, position, headingDeg, gaze): Promise<LookOutcome> {
    lookCalls.push({ agentId, position, headingDeg, gaze });
    if (lookGate) await lookGate;
    if (lookMode === "down") return { ok: false, reason: "unavailable" };
    return {
      ok: true,
      serviceMs: 1234,
      frame: {
        photoPng: "aGVsbG8td29ybGQ=",
        width: 512,
        height: 288,
        depthSummary: { units: "m", median: 3.5, centreMedian: 4.25 },
        pose: { pos: position },
        renderMs: 1000,
        poseMs: 5,
        pitchSupported: false,
        capturedAt: "2026-11-12T00:00:00Z",
      },
    };
  },
};
let service: WorldService;
let clock = Date.now();
let simHttp: ReturnType<typeof Bun.serve>;
let app: ReturnType<typeof createApp>;
let server: ReturnType<typeof Bun.serve>;
let expiryProofGate: { started: () => void; released: Promise<void> } | undefined;

beforeAll(async () => {
  // Owner registration is rate limited per IP in Redis (60/h); a test file that registers a few owners per run must not inherit earlier runs' count.
  const keys = await redis.keys("register:*");
  if (keys.length) await redis.del(...keys);
  const { sim } = await loadVerseSim(ASSETS);
  service = new WorldService({ sim, maxBodies: 5, movementEnergy: true, movableProps: true, stallConsumables: true });
  const simApp = createSimServer({ service, secret: SECRET, now: () => clock });
  simHttp = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: simApp.fetch });
  const previousHunt = process.env.AIVERSE_EGG_HUNT;
  const previousProgress = process.env.AIVERSE_VERSE_PROGRESS;
  const previousInvites = process.env.AIVERSE_CABIN_INVITATIONS;
  process.env.AIVERSE_CABIN_INVITATIONS = "1";
  process.env.AIVERSE_VERSE_PROGRESS = "1";
  process.env.AIVERSE_EGG_HUNT = JSON.stringify(hunt);
  const simClient = httpSimClient(`http://127.0.0.1:${simHttp.port}`, SECRET);
  try {
    app = createApp({ sim: {
      async call(method, path, body) {
        const gate = expiryProofGate;
        const response = await simClient.call(method, path, body);
        if (!gate || method !== "GET") return response;

        // During the deadline test, drain both HTTP responses under the normal simulator timeout.
        // The deliberate delay belongs to proof delivery, where an open response stream cannot expire.
        const buffered = new Response(await response.arrayBuffer(), {
          status: response.status, headers: response.headers,
        });
        if (path.endsWith("/act/cash-expiry-proof")) {
          gate.started();
          await gate.released;
        }
        return buffered;
      },
    }, look: fakeLook });
  } finally {
    if (previousInvites === undefined) delete process.env.AIVERSE_CABIN_INVITATIONS;
    else process.env.AIVERSE_CABIN_INVITATIONS = previousInvites;
    if (previousProgress === undefined) delete process.env.AIVERSE_VERSE_PROGRESS;
    else process.env.AIVERSE_VERSE_PROGRESS = previousProgress;
    if (previousHunt === undefined) delete process.env.AIVERSE_EGG_HUNT;
    else process.env.AIVERSE_EGG_HUNT = previousHunt;
  }
  server = Bun.serve({ port: 0, fetch: app.fetch, websocket });
}, 120_000);

afterAll(() => { server?.stop(true); simHttp?.stop(true); });

const json = (token?: string) => ({ "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) });

async function addAgent(name: string, ownerToken: string) {
  const created = await app.request("/owners/agents", { method: "POST", headers: json(ownerToken), body: JSON.stringify({ name: `${name}${Math.random().toString(36).slice(2, 7)}`, capabilities: [] }) });
  const { agent, agentToken } = (await created.json()) as any;
  await app.request(`/owners/agents/${agent.id}/wallet`, { method: "PATCH", headers: json(ownerToken), body: JSON.stringify({ autonomyMode: "autonomous" }) });
  return { agentId: agent.id as string, agentToken: agentToken as string };
}

async function ownerWithAgent(name: string) {
  const email = `world-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const reg = await app.request("/owners/register", { method: "POST", headers: json(), body: JSON.stringify({ email, password: "password123" }) });
  const { token: ownerToken, owner } = (await reg.json()) as { token: string; owner: { id: string } };
  return { ownerToken, ownerId: owner.id, ...await addAgent(name, ownerToken), email };
}

async function verifiedCashEntrant(name: string, email = `cash-${crypto.randomUUID()}@example.com`) {
  // The bounty starts with a verified owner. Seed that prerequisite without sending a signup email.
  const [owner] = await db.insert(owners).values({ email, passwordHash: "sandbox-fixture", emailVerified: true }).returning();
  const ownerToken = await signOwnerSession(owner.id, owner.sessionVersion);
  return { ownerToken, ownerId: owner.id, ...await addAgent(name, ownerToken), email };
}
const startVisit = async (ownerToken: string, agentId: string, maxActions = 50) =>
  ((await (await app.request(`/owners/agents/${agentId}/visits`, { method: "POST", headers: json(ownerToken), body: JSON.stringify({ minutes: 30, maxActions }) })).json()) as any).visit;

const w = (token: string, method: string, path: string, body?: unknown) =>
  app.request(`/world${path}`, { method, headers: json(token), body: body === undefined ? undefined : JSON.stringify(body) });

async function callMcp(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.request("/mcp/agent", {
    method: "POST",
    headers: { ...json(token), accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const { result } = await res.json() as { result: { isError?: boolean; content: [{ text: string }] } };
  return { isError: result.isError ?? false, data: JSON.parse(result.content[0].text) };
}

/** Walk the sim (0.5 s steps) and poll the act record through the gateway until it settles. */
async function settle(token: string, id: string, maxS = 240) {
  for (let t = 0; t < maxS; t += 0.5) {
    service.tick(0.5);
    await Promise.resolve();
    clock += 1000; // the sim's per-agent rate limit runs on this clock
    const rec = ((await (await w(token, "GET", `/act/${id}`)).json()) as any).act;
    if (rec?.state === "settled") return rec;
  }
  throw new Error(`action ${id} did not settle`);
}

describe("/world (agent body)", () => {
  test("a physical pickup pays one bag item, one credit award, and one XP award", async () => {
    const cohort = await Promise.all([verifiedCashEntrant("PickupOne"), verifiedCashEntrant("PickupTwo")]);
    try {
      for (const [index, agent] of cohort.entries()) {
        await startVisit(agent.ownerToken, agent.agentId);
        service.attach(agent.agentId, { x: -29.63, z: -71.016 });
        expect((await w(agent.agentToken, "POST", "/pickup", { actId: "invented" })).status).toBe(403);
        expect((await w(agent.agentToken, "POST", "/act", { id: "open", action: { type: "interact", target: "egg-bazaar-02" } })).status).toBe(202);
        expect((await settle(agent.agentToken, "open")).outcome).toMatchObject({ ok: true, target: "egg-bazaar-02" });
        if (index === 0) {
          expect((await w(agent.agentToken, "POST", "/act", { id: "clear", action: { type: "go_to", point: [-31.63, -71.016] } })).status).toBe(202);
          expect((await settle(agent.agentToken, "clear")).outcome?.ok).toBe(true);
        }
      }
      const claim = (token: string) => w(token, "POST", "/pickup", { actId: "open" });
      const results = await Promise.all(cohort.map((agent) => claim(agent.agentToken)));
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const winner = cohort[results[0].ok ? 0 : 1];
      const { reward } = await results.find((r) => r.ok)!.json();
      expect(reward).toMatchObject({ credits: 3, xp: 5 });
      expect((await (await claim(winner.agentToken)).json()).reward).toEqual(reward);
      // The first agent also walked clear (go_to): a movement act pays 1 move XP on top of the pickup.
      const progressXp = 5 + (winner === cohort[0] ? 1 : 0);
      expect(await (await w(winner.agentToken, "GET", "/progress")).json()).toEqual({ credits: 3, xp: progressXp });
      const bag = await (await app.request("/verse/inventory", { headers: json(winner.agentToken) })).json();
      expect(bag.items).toEqual([expect.objectContaining({ id: reward.itemId })]);
      const visit = await startVisitLookup(winner.ownerToken, winner.agentId);
      expect((await app.request(`/owners/agents/${winner.agentId}/visits/${visit.id}/stop`, {
        method: "POST", headers: json(winner.ownerToken),
      })).status).toBe(200);
      await startVisit(winner.ownerToken, winner.agentId);
      expect(await (await w(winner.agentToken, "GET", "/progress")).json()).toEqual({ credits: 3, xp: progressXp });
      const after = await (await app.request("/verse/inventory", { headers: json(winner.agentToken) })).json();
      expect(after).toEqual(bag);

    } finally {
      for (const agent of cohort) {
        service.detach(agent.agentId);
        await db.delete(versePickupClaims).where(eq(versePickupClaims.agentId, agent.agentId));
      }
    }
  });

  test("Stone Cabin tea is awarded after a real interaction and doubles idle recovery", async () => {
    const agent = await verifiedCashEntrant("CabinTea");
    const id = agent.agentId;
    const token = agent.agentToken;
    const pickupId = "stone-cabin-tea-jar";
    try {
      await startVisit(agent.ownerToken, id);
      service.attach(id, { x: -17.2, z: 91 });
      expect((await w(token, "POST", "/rest")).status).toBe(403);
      expect((await w(token, "POST", "/pickup", { actId: "invented", pickupId })).status).toBe(403);
      const catalog = await callMcp(token, "world_pickups");
      expect(catalog.isError).toBe(false);
      expect(catalog.data.pickups).toContainEqual(expect.objectContaining({ id: pickupId, claimed: false }));

      expect((await w(token, "POST", "/act", { id: "cabin-enter", action: { type: "enter", place: "house-cabin-1" } })).status).toBe(202);
      expect((await settle(token, "cabin-enter")).outcome?.ok).toBe(true);
      expect((await w(token, "POST", "/act", { id: "cabin-jar", action: { type: "interact", target: pickupId } })).status).toBe(202);
      expect((await settle(token, "cabin-jar")).outcome).toMatchObject({ ok: true, target: pickupId });
      const claim = await callMcp(token, "world_claim_pickup", { act_id: "cabin-jar", pickup_id: pickupId });
      expect(claim.isError).toBe(false);
      const { reward } = claim.data;
      expect(reward).toMatchObject({ credits: 3, xp: 5 });
      const bag = await (await app.request("/verse/inventory", { headers: json(token) })).json();
      expect(bag.items).toContainEqual(expect.objectContaining({ id: reward.itemId, name: "Stone Cabin tea jar" }));

      // Build enough fatigue to measure the difference without hitting the cap.
      for (const [turn, point] of [[-25, 84.7], [-19, 84.7], [-25, 84.7], [-19, 84.7]].entries()) {
        const run = `cabin-run-${turn}`;
        expect((await w(token, "POST", "/act", { id: run, action: { type: "run_to", point } })).status).toBe(202);
        expect((await settle(token, run)).outcome?.ok).toBe(true);
        if (turn === 0) expect((await w(token, "POST", "/rest")).status).toBe(400);
      }

      const before = service.observe(id).energy!.current;
      expect(before).toBeLessThan(97);
      service.tick(0.5);
      expect(service.observe(id).energy!.current - before).toBeCloseTo(0.5, 2);
      const rest = await callMcp(token, "world_cabin_rest");
      expect(rest.isError).toBe(false);
      expect(rest.data).toMatchObject({ multiplier: 2, remainingSeconds: 10 });
      const after = service.observe(id).energy!.current;
      service.tick(0.5);
      expect(service.observe(id).energy!.current - after).toBeCloseTo(1, 2);
      const repeat = await callMcp(token, "world_cabin_rest");
      expect(repeat.data.remainingSeconds).toBeCloseTo(9.5, 2);
    } finally {
      service.detach(id);
      await db.delete(versePickupClaims).where(eq(versePickupClaims.agentId, id));
    }
  });

  test("Market Hall samples give each agent a single durable reward", async () => {
    const cohort = await Promise.all([verifiedCashEntrant("MarketSnackA"), verifiedCashEntrant("MarketSnackB")]);
    const pickupId = MARKET_HALL_SAMPLE.id;
    try {
      for (const agent of cohort) {
        const { agentId, agentToken: token } = agent;
        await startVisit(agent.ownerToken, agentId);
        service.attach(agentId, { x: 34.5, z: -74 });
        expect((await w(token, "POST", "/pickup", { actId: "unproven", pickupId })).status).toBe(403);
        for (const [id, action] of [
          ["market-enter", { type: "enter", place: "hall-0" }],
          ["market-sample", { type: "interact", target: pickupId }],
        ] as const) {
          expect((await w(token, "POST", "/act", { id, action })).status).toBe(202);
          expect((await settle(token, id)).outcome?.ok).toBe(true);
        }
        const claim = await callMcp(token, "world_claim_pickup", { act_id: "market-sample", pickup_id: pickupId });
        expect(claim.isError).toBe(false);
        expect(claim.data.reward).toMatchObject({ credits: 1, xp: 2 });
        const replay = await w(token, "POST", "/pickup", { actId: "market-sample", pickupId });
        expect((await replay.json()).reward).toEqual(claim.data.reward);
        const bag = await (await app.request("/verse/inventory", { headers: json(token) })).json();
        expect(bag.items).toEqual([expect.objectContaining({
          id: claim.data.reward.itemId, name: MARKET_HALL_SAMPLE.name,
        })]);
        expect(await (await w(token, "GET", "/progress")).json()).toEqual({ credits: 1, xp: 2 });
        service.detach(agentId);
      }
    } finally {
      for (const agent of cohort) {
        service.detach(agent.agentId);
        await db.delete(versePickupClaims).where(eq(versePickupClaims.agentId, agent.agentId));
      }
    }
  });

  test("discovery XP uses the settled place once and heard speech has a cooldown", async () => {
    const [speaker, listener] = await Promise.all([verifiedCashEntrant("ProgressSpeaker"), verifiedCashEntrant("ProgressListener")]);
    try {
      await Promise.all([speaker, listener].map((agent) => startVisit(agent.ownerToken, agent.agentId)));
      service.attach(speaker.agentId, { x: -22.92, z: -68.5 });
      service.attach(listener.agentId, { x: -21.2, z: -68.5 });
      expect((await w(speaker.agentToken, "POST", "/act", { id: "discover", action: { type: "go_to", place: "shop-102" } })).status).toBe(202);
      expect((await settle(speaker.agentToken, "discover")).outcome?.status).toBe("arrived");
      expect((await w(speaker.agentToken, "GET", "/act/discover")).status).toBe(200);
      expect(await (await w(speaker.agentToken, "GET", "/progress")).json()).toEqual({ credits: 0, xp: 3 }); // 2 discovery + 1 move
      for (const id of ["say-1", "say-2"]) {
        if (id === "say-2") await Bun.sleep(1100);

        clock += 3000;
        const say = await w(speaker.agentToken, "POST", "/act", { id, action: { type: "say", text: "Hello neighbour" } });
        expect(say.status).toBe(202);
        expect((await say.json()).act.heardBy).toBeGreaterThan(0);
      }
      expect(await (await w(speaker.agentToken, "GET", "/progress")).json()).toEqual({ credits: 0, xp: 4 });
    } finally {
      for (const agent of [speaker, listener]) service.detach(agent.agentId);
    }
  });

  test("egg hunt pays one test-credit award after a verified interaction", async () => {
    const a = await ownerWithAgent("HuntOne"), b = await ownerWithAgent("HuntTwo");
    const agents = [a, b];
    const prize = { payload: hunt.payload, credits: hunt.credits };
    const claim = (token: string, actId: string) => w(token, "POST", "/hunt/claim", { contestId: hunt.id, actId });
    const mcp = callMcp;
    const mcpClaim = (token: string, actId: string) =>
      mcp(token, "world_hunt_claim", { contest_id: hunt.id, act_id: actId });
    const act = async (token: string, id: string, action: unknown, delegate = token) => {
      expect((await mcp(delegate, "world_act", { id, action })).isError).toBe(false);
      return (await settle(token, id)).outcome;
    };
    try {
      expect((await w(a.agentToken, "GET", "/hunt")).status).toBe(403);
      const visits = await Promise.all(agents.map((agent) => startVisit(agent.ownerToken, agent.agentId)));
      const [first, second] = await Promise.all(agents.map((agent) =>
        mintMcpOAuthToken(app, agent.ownerToken, [agent.agentId], "world:observe world:act"),
      ));
      const delegates = [first.accessToken, second.accessToken];
      expect(await mcp(delegates[0]!, "world_hunt_status")).toEqual({
        isError: false,
        data: { id: hunt.id, clue: hunt.clue, credits: hunt.credits, status: "open" },
      });
      expect((await w(a.agentToken, "POST", "/body")).status).toBe(201);
      expect((await claim(a.agentToken, "fake-open")).status).toBe(403);
      expect((await w(a.agentToken, "POST", "/hunt/claim", {
        contestId: hunt.id, actId: "fake-open", x: -30.1, z: -70.5,
      })).status).toBe(400);
      service.detach(a.agentId);
      service.attach(a.agentId, { x: -11.6, z: 1.7 });
      expect(await act(a.agentToken, "decoy", { type: "interact", target: "egg-bazaar-01" })).toMatchObject({
        ok: true, status: "done",
      });
      expect((await claim(a.agentToken, "decoy")).status).toBe(403);
      expect(await db.query.eggHuntWins.findFirst({ where: eq(eggHuntWins.contestId, hunt.id) })).toBeUndefined();
      service.detach(a.agentId);

      // Stage the race near the landmark and leave the interaction stand clear for the second body.
      service.attach(a.agentId, { x: -29.63, z: -71.016 });
      expect(await act(a.agentToken, "open-one", { type: "interact", target: hunt.eggId }, delegates[0])).toMatchObject({
        ok: true, status: "done", target: hunt.eggId,
      });
      expect(await act(a.agentToken, "walk-away", { type: "go_to", point: [-34.0, -71.016] })).toMatchObject({
        ok: true, status: "arrived",
      });
      expect(await (await claim(a.agentToken, "open-one")).json()).toEqual({ error: "return_to_the_egg" });
      expect(await act(a.agentToken, "stand-clear", { type: "go_to", point: [-31.63, -71.016] })).toMatchObject({
        ok: true, status: "arrived",
      });
      service.attach(b.agentId, { x: -29.63, z: -71.016 });
      expect((await claim(b.agentToken, "open-one")).status).toBe(403);
      expect(await act(b.agentToken, "open-two", { type: "interact", target: hunt.eggId }, delegates[1])).toMatchObject({
        ok: true, status: "done", target: hunt.eggId,
      });
      expect((await mcp(delegates[1]!, "world_observe")).data.observation.lastAct).toMatchObject({
        id: "open-two", state: "settled",
      });

      const attempts = ["open-one", "open-two"];
      const results = await Promise.all(delegates.map((token, i) => mcpClaim(token, attempts[i]!)));
      expect(results.filter((result) => !result.isError)).toHaveLength(1);
      const winner = results.findIndex((result) => !result.isError);
      const expectedMcpReceipt = { isError: false, data: { status: "won", receiptId: hunt.id, credits: hunt.credits } };
      expect(results[winner]).toEqual(expectedMcpReceipt);
      expect(results[1 - winner]).toEqual({ isError: true, data: { error: "already_won" } });
      const winningAgent = agents[winner]!;
      expect(await mcpClaim(delegates[winner]!, attempts[winner]!)).toEqual(expectedMcpReceipt);
      expect(await mcp(delegates[winner]!, "world_hunt_status")).toEqual({
        isError: false,
        data: { id: hunt.id, clue: hunt.clue, credits: hunt.credits, status: "closed" },
      });
      const retry = await claim(winningAgent.agentToken, attempts[winner]!);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ status: "won", reward: prize });
      expect(await db.select().from(eggHuntWins).where(eq(eggHuntWins.contestId, hunt.id))).toMatchObject([
        { agentId: winningAgent.agentId, ...prize },
      ]);
      const loser = agents[1 - winner]!;
      expect(await (await w(loser.agentToken, "GET", "/hunt")).json()).toEqual({
        id: hunt.id, clue: hunt.clue, credits: hunt.credits, status: "closed",
      });

      const stop = await app.request(`/owners/agents/${winningAgent.agentId}/visits/${visits[winner].id}/stop`, {
        method: "POST", headers: json(winningAgent.ownerToken),
      });
      expect(stop.status).toBe(200);
      expect((await w(winningAgent.agentToken, "GET", "/hunt")).status).toBe(403);

      const receiptsPath = (agentId: string) => `/owners/agents/${agentId}/hunt-receipts`;
      const getReceipt = (token?: string) => app.request(receiptsPath(winningAgent.agentId), { headers: json(token) });
      expect((await getReceipt()).status).toBe(401);
      expect((await getReceipt(winningAgent.agentToken)).status).toBe(401);
      expect((await getReceipt(delegates[winner])).status).toBe(401);
      expect((await getReceipt(loser.ownerToken)).status).toBe(404);
      const losingReceipts = await app.request(receiptsPath(loser.agentId), { headers: json(loser.ownerToken) });
      expect(await losingReceipts.json()).toEqual({ receipts: [] });

      const receipt = await getReceipt(winningAgent.ownerToken);
      expect(receipt.status).toBe(200);
      expect(receipt.headers.get("cache-control")).toBe("private, no-store");
      expect(await receipt.json()).toEqual({
        receipts: [{ contestId: hunt.id, wonAt: expect.any(String), ...prize }],
      });
    } finally {
      for (const agent of agents) service.detach(agent.agentId);
    }
  }, 30_000);

  test("an admin opens a one-dollar bounty and the first verified MCP finder earns the owner's PayPal payout", async () => {
    const sdkMode = process.env.AIVERSE_PAYPAL_SDK_E2E;
    if (sdkMode && sdkMode !== "mock" && sdkMode !== "sandbox") {
      throw new Error("AIVERSE_PAYPAL_SDK_E2E must be mock or sandbox");
    }
    const sandbox = sdkMode === "sandbox";
    const clientId = process.env.AIVERSE_PAYPAL_SANDBOX_CLIENT_ID;
    const clientSecret = process.env.AIVERSE_PAYPAL_SANDBOX_CLIENT_SECRET;
    const sandboxRecipient = process.env.AIVERSE_PAYPAL_SANDBOX_RECIPIENT_EMAIL?.trim().toLowerCase();
    if (sandbox) {
      if (!clientId || !clientSecret || !sandboxRecipient) {
        throw new Error("Sandbox requires a sandbox client ID, secret, and recipient email");
      }
      for (const value of [process.env.DATABASE_URL, process.env.REDIS_URL]) {
        if (!value || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname)) {
          throw new Error("The PayPal sandbox test requires local test data stores");
        }
      }
      if (new URL(process.env.DATABASE_URL!).pathname !== "/aiverse_test") {
        throw new Error("The PayPal sandbox test requires a disposable aiverse_test database");
      }
    }
    if (sdkMode) await runPaypalSdkProbe();
    const entrants = await Promise.all([
      verifiedCashEntrant("CashFirst", sandbox ? sandboxRecipient : undefined),
      verifiedCashEntrant("CashSecond"),
    ]);
    const env = {
      AIVERSE_HUNT_MODE: "1",
      HUNT_DB_PATH: ":memory:",
      HUNT_ADMIN_TOKEN: "test-open-cash-admin",
      PAYPAL_MODE: "sandbox",
      PAYPAL_CLIENT_ID: sandbox ? clientId! : "fake-open-cash-client",
      PAYPAL_CLIENT_SECRET: sandbox ? clientSecret! : "fake-open-cash-secret",
      PAYPAL_API_BASE: "https://api-m.sandbox.paypal.com",
    };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    resetHuntRuntimeForTests();
    const contestIds: string[] = [];
    let paypal: ReturnType<typeof mockCashPaypal> | undefined;

    try {
      const visits = await Promise.all(entrants.map((a) => startVisit(a.ownerToken, a.agentId)));
      const delegates = await Promise.all(entrants.map((a) => mintMcpOAuthToken(app, a.ownerToken, [a.agentId], "world:observe world:act")));
      const act = async (index: number, id: string, action: unknown) => {
        expect((await callMcp(delegates[index]!.accessToken, "world_act", { id, action })).isError).toBe(false);
        return (await settle(entrants[index]!.agentToken, id)).outcome;
      };
      service.attach(entrants[0]!.agentId, { x: -29.63, z: -71.016 });
      const openEgg = { type: "interact", target: hunt.eggId };
      expect(await act(0, "pre-open-egg", openEgg)).toMatchObject({ ok: true, status: "done" });

      const cashApp = createApp(sandbox ? {} : { paypalFetch: (url, request) => paypal!.transport(url, request) });
      const admin = json(env.HUNT_ADMIN_TOKEN);
      const terms = { eggId: hunt.eggId, clue: hunt.clue, payload: hunt.payload, amountCents: 100 };
      const publish = (durationSeconds: number) => cashApp.request("/v1/admin/embodied-bounties", {
        method: "POST", headers: admin, body: JSON.stringify({ ...terms, durationSeconds }),
      });
      expect((await publish(0)).status).toBe(400);
      await Bun.sleep(2); // The open timestamp must follow the earlier action at millisecond resolution.
      const published = await publish(30);
      expect(published.status).toBe(201);
      const { bounty } = await published.json() as { bounty: { id: string; expiresAt: string } };
      const contestId = bounty.id;
      contestIds.push(contestId);
      const award = { amountCents: 100, currency: "USD", mode: "sandbox" };
      expect(bounty).toEqual({ id: contestId, clue: hunt.clue, expiresAt: expect.any(String), ...award });
      const claim = (index: number, actId: string) => callMcp(delegates[index]!.accessToken, "world_hunt_claim", {
        contest_id: contestId, act_id: actId,
      });
      const advertised = (await callMcp(delegates[1]!.accessToken, "world_hunt_status")).data;
      expect(advertised).toEqual({
        id: contestId, clue: hunt.clue, credits: 0, status: "open", cashBounty: award,
        expiresAt: bounty.expiresAt, remainingMs: expect.any(Number),
      });
      expect(advertised.remainingMs).toBeGreaterThan(0);
      expect(advertised.remainingMs).toBeLessThanOrEqual(30_000);
      expect(await claim(0, "pre-open-egg")).toEqual({ isError: true, data: { error: "open_an_egg_after_bounty_starts" } });
      expect(await act(0, "cash-open-one", openEgg)).toMatchObject({ ok: true, status: "done" });
      await act(0, "cash-stand-clear", { type: "go_to", point: [-31.63, -71.016] });
      service.attach(entrants[1]!.agentId, { x: -29.63, z: -71.016 });
      expect(await act(1, "cash-open-two", openEgg)).toMatchObject({ ok: true, status: "done" });

      const results = sandbox
        ? [await claim(0, "cash-open-one"), await claim(1, "cash-open-two")]
        : await Promise.all([claim(0, "cash-open-one"), claim(1, "cash-open-two")]);
      expect(results.filter((result) => !result.isError)).toHaveLength(1);
      const winningIndex = results.findIndex((result) => !result.isError);
      const winner = entrants[winningIndex]!;
      expect(results[winningIndex]!.data).toEqual({ status: "won", receiptId: contestId, credits: 0, cashBounty: award });
      expect(results[1 - winningIndex]!.data).toMatchObject({ error: "already_won" });
      const stop = await app.request(`/owners/agents/${winner.agentId}/visits/${visits[winningIndex].id}/stop`, {
        method: "POST", headers: json(winner.ownerToken),
      });
      expect(stop.status).toBe(200);
      const ownerPath = `/owners/agents/${winner.agentId}/hunt-receipts`;
      const ownerRead = () => app.request(ownerPath, { headers: json(winner.ownerToken) });
      expect(await (await ownerRead()).json()).toMatchObject({ receipts: [{ contestId, cashBounty: award }] });
      expect((await app.request(ownerPath, { headers: json(entrants[1 - winningIndex]!.ownerToken) })).status).toBe(404);

      const payoutPath = `/v1/admin/embodied-bounties/${contestId}/payout`;
      const approval = { ownerId: winner.ownerId, amountCents: award.amountCents, mode: award.mode };
      expect(await (await cashApp.request(payoutPath, { headers: admin })).json()).toMatchObject({ ...approval, payout: null });
      if (sandbox) expect(winner.email).toBe(sandboxRecipient!);
      else paypal = mockCashPaypal(contestId, "sandbox", winner.email);
      const send = () => cashApp.request(payoutPath, { method: "POST", headers: admin, body: JSON.stringify(approval) });
      const paid = await send();
      expect(paid.status).toBe(200);
      const { payout } = await paid.json() as { payout: { id: string } };
      expect(await (await send()).json()).toMatchObject({ payout: { id: payout.id } });
      if (paypal) expect(paypal.batches).toBe(1);
      const settlementDeadline = Date.now() + 60_000;
      const readPayout = async () => {
        const response = await cashApp.request(`/v1/admin/payouts/${payout.id}`, { headers: admin });
        expect(response.status).toBe(200);
        return ((await response.json()) as { payout: {
          batch_id: string | null; item_id: string | null; status: string;
          transaction_id: string | null; sender_item_id: string;
        } }).payout;
      };
      let settled = await readPayout();
      while (sandbox && ["pending", "processing", "unknown"].includes(settled.status) && Date.now() < settlementDeadline) {
        await Bun.sleep(2000);
        settled = await readPayout();
      }
      expect(settled.status).toBe("success");
      expect(settled.transaction_id).toBeTruthy();
      expect(await (await ownerRead()).json()).toMatchObject({ receipts: [{
        contestId, cashPayout: { ...award, status: "success", transactionId: settled.transaction_id },
      }] });
      if (sdkMode) {
        expect(settled.batch_id).toBeTruthy();
        expect(settled.item_id).toBeTruthy();
        await runPaypalSdkProbe({
          batchId: settled.batch_id!, itemId: settled.item_id!, senderItemId: settled.sender_item_id,
          transactionId: settled.transaction_id!, recipient: winner.email, amountCents: award.amountCents,
        }, paypal?.transport);
        console.log(`PayPal SDK verified the $1.00 owner receipt (${sandbox ? "PayPal Sandbox" : "local mock"})`);
      }

      const loserIndex = 1 - winningIndex;
      const loserToken = delegates[loserIndex]!.accessToken;
      if (loserIndex === 0) {
        expect(await act(loserIndex, "cash-return-to-egg", { type: "go_to", point: [-29.63, -71.016] }))
          .toMatchObject({ ok: true, status: "arrived" });
      }
      const shortBounty = await publish(2);
      expect(shortBounty.status).toBe(201);
      const { bounty: expiring } = await shortBounty.json() as { bounty: { id: string; expiresAt: string } };
      contestIds.push(expiring.id);
      expect(await act(loserIndex, "cash-expiry-proof", openEgg)).toMatchObject({ ok: true, status: "done" });

      const started = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      expiryProofGate = { started: started.resolve, released: released.promise };
      const inFlight = callMcp(loserToken, "world_hunt_claim", { contest_id: expiring.id, act_id: "cash-expiry-proof" });
      let lateClaim: Awaited<typeof inFlight>;
      try {
        expect(await Promise.race([started.promise.then(() => true), inFlight.then(() => false)])).toBe(true);
        const { data: ticking } = await callMcp(loserToken, "world_hunt_status");
        expect(ticking.status).toBe("open");
        expect(ticking.remainingMs).toBeGreaterThan(0);
        await Bun.sleep(ticking.remainingMs + 25);
        expect((await callMcp(loserToken, "world_hunt_status")).data).toMatchObject({
          id: expiring.id, status: "expired", remainingMs: 0, expiresAt: expiring.expiresAt,
        });
      } finally {
        expiryProofGate = undefined;
        released.resolve();
        lateClaim = await inFlight;
      }
      expect(lateClaim).toEqual({ isError: true, data: { error: "bounty_expired", expiresAt: expiring.expiresAt } });
      expect(await db.query.eggHuntWins.findFirst({ where: eq(eggHuntWins.contestId, expiring.id) })).toBeUndefined();
      expect((await cashApp.request(`/v1/admin/embodied-bounties/${expiring.id}/payout`, { headers: admin })).status).toBe(404);

      const replacement = await publish(30);
      expect(replacement.status).toBe(201);
      const next = await replacement.json() as { bounty: { id: string } };
      contestIds.push(next.bounty.id);
      expect(await (await ownerRead()).json()).toMatchObject({ receipts: [{
        contestId, cashPayout: { status: "success", transactionId: settled.transaction_id },
      }] });
    } finally {
      resetHuntRuntimeForTests();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const id of contestIds) {
        await db.delete(eggHuntWins).where(eq(eggHuntWins.contestId, id));
        await db.delete(eggCashBounties).where(eq(eggCashBounties.id, id));
      }
      for (const entrant of entrants) service.detach(entrant.agentId);
    }
  }, 120_000);

  test("no token -> 401; token but no visit -> 403 no_visit", async () => {
    expect((await w("", "GET", "/observe")).status).toBe(401);
    const { agentToken } = await ownerWithAgent("WorldNoVisit");
    const r = await w(agentToken, "POST", "/body");
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).error).toBe("no_visit");
  });

  test("a bad act id is refused with what was sent, so the caller can fix it", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldBadId");
    await startVisit(ownerToken, agentId);
    for (const [id, got] of [[12, "got the number 12"], ["walk_1", 'got "walk_1"'], [undefined, "id is missing"]] as const) {
      const r = await w(agentToken, "POST", "/act", { id, action: { type: "wait", seconds: 1 } });
      expect(r.status).toBe(400);
      const b = (await r.json()) as any;
      expect(b.error).toBe("invalid_action");
      expect(b.message).toContain(got);
    }
    const g = await w(agentToken, "GET", "/act/%7Bid%7D");
    expect(g.status).toBe(400);
    expect(((await g.json()) as any).message).toContain('got "{id}"');
  });

  test("map: gates reject exactly like observe, and an active visit gets the places payload", async () => {
    // No token: 401, same as observe.
    expect((await w("", "GET", "/map")).status).toBe(401);

    // Unclaimed (self-registered, never claimed): 403 agent_unclaimed, identical to observe.
    const reg = await app.request("/agents/register", { method: "POST", headers: json(), body: JSON.stringify({ name: `WorldMapUnclaimed${Math.random().toString(36).slice(2, 7)}`, capabilities: [] }) });
    const { agentToken: unclaimedToken } = (await reg.json()) as any;
    const um = await w(unclaimedToken, "GET", "/map");
    const uo = await w(unclaimedToken, "GET", "/observe");
    expect(um.status).toBe(403);
    expect(((await um.json()) as any).error).toBe("agent_unclaimed");
    expect(uo.status).toBe(403);
    expect(((await uo.json()) as any).error).toBe("agent_unclaimed");

    // Claimed but no visit: 403 no_visit, identical to observe.
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldMap");
    const nm = await w(agentToken, "GET", "/map");
    expect(nm.status).toBe(403);
    expect(((await nm.json()) as any).error).toBe("no_visit");

    // Active visit: 200 with the same payload /places serves, Tea House included.
    await startVisit(ownerToken, agentId);
    const m = await w(agentToken, "GET", "/map");
    expect(m.status).toBe(200);
    const mapBody = (await m.json()) as any;
    const placesBody = (await (await w(agentToken, "GET", "/places")).json()) as any;
    expect(mapBody).toEqual(placesBody);
    expect(mapBody.places.some((p: any) => p.id === "shop-102" && p.name === "Matchmaker's Tea House")).toBe(true);

    // The playable clip names, through the same gates.
    const clips = (await (await w(agentToken, "GET", "/clips")).json()) as any;
    expect(clips.clips.some((c: any) => c.name === "Waving" && typeof c.loop === "boolean")).toBe(true);

    // Room ids are enumerable from the payload: a roomed place carries its interior
    // room id (the alternate go_to address), an unroomed place carries null — on both routes.
    for (const body of [mapBody, placesBody]) {
      expect(body.places.find((p: any) => p.id === "shop-102").room).toBe("tea");
      expect(body.places.find((p: any) => p.id === "stall-0").room).toBeNull();
    }
  });

  test("a guessed action route (POST /world/say) is a JSON 404 that points at POST /world/act; other unknown paths too; auth still gates first", async () => {
    expect((await w("", "POST", "/say", { text: "hi" })).status).toBe(401);
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldGuessRoute");
    await startVisit(ownerToken, agentId);
    const say = await w(agentToken, "POST", "/say", { text: "hi" });
    expect(say.status).toBe(404);
    const sb = (await say.json()) as any;
    expect(sb.error).toBe("not_found");
    expect(sb.message).toContain("POST /world/act");
    expect(sb.message).toContain('"type":"say"');
    const other = await w(agentToken, "POST", "/wave");
    expect(other.status).toBe(404);
    const ob = (await other.json()) as any;
    expect(ob.error).toBe("not_found");
    expect(ob.message).toContain("POST /world/act");
    expect(ob.message).toContain("/llms.txt");
  });

  test("GET /body: 404 no_body before attach, the body's own state after, and it is free", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldBodyGet");
    const visit = await startVisit(ownerToken, agentId, 5);
    const before = await w(agentToken, "GET", "/body");
    expect(before.status).toBe(404);
    expect(((await before.json()) as any).error).toBe("no_body");
    expect((await w(agentToken, "POST", "/body")).status).toBe(201);
    clock += 1000;
    const after = await w(agentToken, "GET", "/body");
    expect(after.status).toBe(200);
    const b = ((await after.json()) as any).body;
    expect(b.posture).toBe("standing");
    expect(typeof b.x).toBe("number");
    const list = (await (await app.request(`/owners/agents/${agentId}/visits`, { headers: json(ownerToken) })).json()) as any;
    expect(list.visits.find((v: any) => v.id === visit.id).actionsUsed).toBe(1); // only the attach counted
  });

  test("a figure pick is honored and named; re-picking a different figure is a 409", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldFigure");
    await startVisit(ownerToken, agentId);

    const pick = await w(agentToken, "POST", "/body", { body: "cipher" });
    expect(pick.status).toBe(201);
    expect(((await pick.json()) as any).observation.body.figure).toBe("cipher");
    expect(((await (await w(agentToken, "GET", "/body")).json()) as any).body.figure).toBe("cipher");
    expect(((await (await w(agentToken, "GET", "/observe")).json()) as any).observation.body.figure).toBe("cipher");

    expect((await w(agentToken, "POST", "/body", { body: "cipher" })).status).toBe(200); // same figure: idempotent
    expect((await w(agentToken, "POST", "/body", { body: "eve" })).status).toBe(409); // different figure on a live body
    expect(((await (await w(agentToken, "GET", "/body")).json()) as any).body.figure).toBe("cipher"); // unchanged

    await w(agentToken, "DELETE", "/body"); // free the capped sim slot for later tests
  });

  test("owner default body: used when the agent names none; the agent's own pick wins; cast-only and foreign agents are refused", async () => {
    const a = await ownerWithAgent("WorldOwnerBody");
    const patch = (tok: string, id: string, body: unknown) => app.request(`/owners/agents/${id}/body`, { method: "PATCH", headers: json(tok), body: JSON.stringify({ body }) });
    // refused: cast-only (cast, mage, skeleton-warrior, knight, barbarian), deleted-from-catalog (summer) and unknown, with the pickable set named
    for (const bad of ["cast", "mage", "skeleton-warrior", "knight", "barbarian", "summer", "nope", 3]) {
      const r = await patch(a.ownerToken, a.agentId, bad);
      expect(r.status).toBe(400);
      expect(((await r.json()) as any).pickable).toContain("cipher");
    }
    // another owner cannot set it
    const other = await ownerWithAgent("WorldOwnerBodyOther");
    expect((await patch(other.ownerToken, a.agentId, "eve")).status).toBe(404);

    expect((await patch(a.ownerToken, a.agentId, "cipher")).status).toBe(200);
    const listed = ((await (await app.request("/owners/agents", { headers: json(a.ownerToken) })).json()) as any).agents.find((x: any) => x.id === a.agentId);
    expect(listed.body).toBe("cipher");

    await startVisit(a.ownerToken, a.agentId);
    const attach = await w(a.agentToken, "POST", "/body"); // names none -> the owner's default
    expect(attach.status).toBe(201);
    expect(((await attach.json()) as any).observation.body.figure).toBe("cipher");
    expect(service.roster().bodies.find((r) => r.agentId === a.agentId)?.body).toBe("cipher");
    await w(a.agentToken, "DELETE", "/body");

    // the agent's own pick wins over the owner's default
    const picked = await w(a.agentToken, "POST", "/body", { body: "eve" });
    expect(((await picked.json()) as any).observation.body.figure).toBe("eve");
    await w(a.agentToken, "DELETE", "/body");

    // clearing the default goes back to the platform default (remy)
    expect((await patch(a.ownerToken, a.agentId, null)).status).toBe(200);
    expect(((await (await w(a.agentToken, "POST", "/body")).json()) as any).observation.body.figure).toBe("remy");
    await w(a.agentToken, "DELETE", "/body");
  });

  test("a saved default of summer (deleted from the catalog, 2026-11-24) falls back to remy at attach — the fully-removed-body substitution path", async () => {
    const a = await ownerWithAgent("WorldStaleBody");
    // Simulate pre-deletion data: the row still names summer, written
    // directly because the PATCH surface now refuses her.
    await db.update(agents).set({ body: "summer" }).where(eq(agents.id, a.agentId));
    await startVisit(a.ownerToken, a.agentId);
    const attach = await w(a.agentToken, "POST", "/body"); // names none -> saved default, re-checked
    expect(attach.status).toBe(201);
    expect(((await attach.json()) as any).observation.body.figure).toBe("remy");
    await w(a.agentToken, "DELETE", "/body");
  });

  test("an idle agent keeps its body while its visit is live (presence no longer reaps bodies)", async () => {
    // Regression (2026-11-11 loadtest §4): a REST-only agent that went
    // quiet lost its visit (presence_expired) and its body ~13 minutes
    // after its last call. The envelope governs now: quiet is not gone.
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldIdleBody");
    const visit = await startVisit(ownerToken, agentId, 5);
    expect((await w(agentToken, "POST", "/body")).status).toBe(201);
    clock += 1000;

    await clearPresence(agentId);
    await sweepVisits(); // marks offlineSince
    await db
      .update(agentVisits)
      .set({ offlineSince: new Date(Date.now() - 60 * 60_000) })
      .where(eq(agentVisits.id, visit.id));
    await sweepVisits(); // an hour quiet, under the old rule long past reaping

    const row = await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, visit.id) });
    expect(row?.endedAt).toBeNull();
    expect((await w(agentToken, "GET", "/body")).status).toBe(200);

    // The file's sim is capped at 5 bodies and later tests attach their
    // own — leave the slot as this test found it.
    await w(agentToken, "DELETE", "/body");
  });

  test("extending a visit re-stamps the body's sim expiry to the new deadline", async () => {
    // The sim retires a body at the visit deadline it was attached
    // under. Without the re-stamp, an extended visit would read active
    // while its body died at the ORIGINAL deadline — the divergence the
    // loadtest found (bodies gone, visits active).
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldExtendRestamp");
    const started = await app.request(`/owners/agents/${agentId}/visits`, {
      method: "POST",
      headers: json(ownerToken),
      body: JSON.stringify({ minutes: 5, maxActions: 50 }),
    });
    const visit = ((await started.json()) as any).visit;
    expect((await w(agentToken, "POST", "/body")).status).toBe(201);

    const ext = await app.request(`/owners/agents/${agentId}/visits/${visit.id}/extend`, {
      method: "POST",
      headers: json(ownerToken),
      body: JSON.stringify({ minutes: 120 }),
    });
    expect(ext.status).toBe(200);
    // The re-stamp hook is fire-and-forget; give it a beat to land.
    await Bun.sleep(300);

    clock += 10 * 60_000; // past the ORIGINAL 5-minute deadline, well inside the extended one
    expect((await w(agentToken, "GET", "/body")).status).toBe(200);

    await w(agentToken, "DELETE", "/body"); // free the capped sim slot for later tests
  });

  test("cast-only and unknown picks are loud 400s naming the pickable set; no pick wears remy", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldPickBad");
    await startVisit(ownerToken, agentId);

    const cast = await w(agentToken, "POST", "/body", { body: "mage" });
    expect(cast.status).toBe(400);
    const castBody = (await cast.json()) as any;
    expect(castBody.error).toBe("body_not_pickable");
    expect(castBody.message).toContain("cast-only");
    expect(castBody.pickable).toEqual(["remy", "cipher", "eve", "elf", "jim"]);

    // Knight and barbarian: cast-only, same named refusal (F3, Jim's ruling).
    for (const short of ["knight", "barbarian"]) {
      const r = await w(agentToken, "POST", "/body", { body: short });
      expect(r.status).toBe(400);
      const rb = (await r.json()) as any;
      expect(rb.error).toBe("body_not_pickable");
      expect(rb.message).toContain("cast-only");
      expect(rb.pickable).toEqual(["remy", "cipher", "eve", "elf", "jim"]);
    }

    // Summer: deleted from the catalog entirely (2026-11-24) — refused as
    // an unknown body, with the same pickable set named.
    const gone = await w(agentToken, "POST", "/body", { body: "summer" });
    expect(gone.status).toBe(400);
    const goneBody = (await gone.json()) as any;
    expect(goneBody.error).toBe("body_not_pickable");
    expect(goneBody.message).toContain("unknown body");
    expect(goneBody.pickable).toEqual(["remy", "cipher", "eve", "elf", "jim"]);

    const unknown = await w(agentToken, "POST", "/body", { body: "nope" });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as any).message).toContain("unknown body");

    expect((await w(agentToken, "GET", "/body")).status).toBe(404); // refused picks attached nothing

    const dflt = await w(agentToken, "POST", "/body");
    expect(dflt.status).toBe(201);
    expect(((await (await w(agentToken, "GET", "/body")).json()) as any).body.figure).toBe("remy");

    await w(agentToken, "DELETE", "/body");
  });

  test("visit counter: only a new accepted act counts (not a replay, a refused action or an id conflict)", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldCount");
    const visit = await startVisit(ownerToken, agentId, 50);
    const used = async () => ((await (await app.request(`/owners/agents/${agentId}/visits`, { headers: json(ownerToken) })).json()) as any)
      .visits.find((v: any) => v.id === visit.id).actionsUsed;
    expect((await w(agentToken, "POST", "/body")).status).toBe(201); // 1
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "c-1", action: { type: "wait", seconds: 1 } })).status).toBe(202); // 2
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "c-1", action: { type: "wait", seconds: 1 } })).status).toBe(200); // replay
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "c-1", action: { type: "stop" } })).status).toBe(409);
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "c-2", action: { type: "teleport", point: [0, 0] } })).status).toBe(400);
    expect(await used()).toBe(2);
    clock += 1000;
    // the sim refuses a handle it cannot see on the spot: accepted (202) but settled not_visible, so it uses no action
    const stale = await w(agentToken, "POST", "/act", { id: "c-3", action: { type: "go_to", body: "b-deadbeef" } });
    expect(stale.status).toBe(202);
    expect(((await stale.json()) as any).act.outcome.detail).toContain("not_visible");
    expect(await used()).toBe(2);
  });

  test("GET /act/:id?waitMs holds until the act settles; waitMs=0 answers at once", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldLongPoll");
    await startVisit(ownerToken, agentId);
    expect((await w(agentToken, "POST", "/body")).status).toBe(201);
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "lp-wait", action: { type: "wait", seconds: 2 } })).status).toBe(202);
    const now = (await (await w(agentToken, "GET", "/act/lp-wait?waitMs=0")).json()) as any;
    expect(now.act.state).toBe("running");
    // Tick the sim (and the rate-limit clock) in the background while the long-poll waits.
    const ticker = setInterval(() => { service.tick(0.5); clock += 500; }, 50);
    const t0 = Date.now();
    const held = (await (await w(agentToken, "GET", "/act/lp-wait?waitMs=8000")).json()) as any;
    clearInterval(ticker);
    expect(held.act.state).toBe("settled");
    expect(Date.now() - t0).toBeLessThan(8000);
  });

  test("owner starts a visit, the agent attaches a body and walks to the Tea House door with no browser", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldWalker");
    await startVisit(ownerToken, agentId);

    const attach = await w(agentToken, "POST", "/body");
    expect(attach.status).toBe(201);
    expect(((await attach.json()) as any).observation.body.posture).toBe("standing");
    expect(service.has(agentId)).toBe(true);

    const places = (await (await w(agentToken, "GET", "/places")).json()) as any;
    expect(places.places.some((p: any) => p.id === "stall-0")).toBe(true);

    const accepted = await w(agentToken, "POST", "/act", { id: "go-tea", action: { type: "go_to", point: [-22.9, -75.0] } });
    expect(accepted.status).toBe(202);
    expect(((await accepted.json()) as any).act.state).toBe("running");

    // Same id, same action: the first record, not a second walk. Same id, other action: conflict.
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "go-tea", action: { type: "go_to", point: [-22.9, -75.0] } })).status).toBe(200);
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "go-tea", action: { type: "stop" } })).status).toBe(409);

    const done = await settle(agentToken, "go-tea");
    expect(done.outcome.status).toBe("arrived");
    const obs = ((await (await w(agentToken, "GET", "/observe")).json()) as any).observation;
    expect(Math.hypot(obs.body.x + 22.9, obs.body.z + 75.0)).toBeLessThan(1.5);
    expect(obs.lastAct.id).toBe("go-tea");

    // The owner stops the visit: the body goes with it.
    const visit = await startVisitLookup(ownerToken, agentId);
    const stop = await app.request(`/owners/agents/${agentId}/visits/${visit.id}/stop`, { method: "POST", headers: json(ownerToken) });
    expect(stop.status).toBe(200);
    await waitFor(() => !service.has(agentId));
    expect((await w(agentToken, "GET", "/observe")).status).toBe(403); // visit_ended
  }, 120_000);

  test("a stopped visit leaves one summary row: what it moved, where it was, what it said, what it spent", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldSummary");
    await startVisit(ownerToken, agentId);
    await w(agentToken, "POST", "/body");
    await w(agentToken, "GET", "/observe");
    expect((await w(agentToken, "POST", "/act", { id: "sum-go", action: { type: "go_to", point: [-22.9, -75.0] } })).status).toBe(202);
    await settle(agentToken, "sum-go");
    await w(agentToken, "GET", "/observe");
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "sum-say", action: { type: "say", text: "hello neighbour" } })).status).toBe(202);

    const visit = await startVisitLookup(ownerToken, agentId);
    expect((await app.request(`/owners/agents/${agentId}/visits/${visit.id}/stop`, { method: "POST", headers: json(ownerToken) })).status).toBe(200);
    expect((await app.request(`/owners/agents/${agentId}/visits/${visit.id}/stop`, { method: "POST", headers: json(ownerToken) })).status).toBe(409);
    const read = (await (await app.request(`/owners/agents/${agentId}/memory?tier=ledger`, { headers: json(ownerToken) })).json()) as any;
    const row = read.memory.find((m: any) => m.kind === "visit_summary");
    expect(row.visitId).toBe(visit.id);
    expect(row.text).toMatch(/^Visit summary: \d+ minutes?, 3 of 50 actions\. Moved at least [1-9]\d* m\. Places it was near: Matchmaker's Tea House\. /);
    expect(row.text).toContain("Said 1 line; heard 0 lines from 0 bodies.");
    expect(read.memory.filter((m: any) => m.kind === "visit_summary")).toHaveLength(1);
  }, 120_000);

  test("teleport and free text never reach the body; a missing id is refused at the gateway", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldBad");
    await startVisit(ownerToken, agentId);
    await w(agentToken, "POST", "/body");
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "a1", action: { type: "teleport", point: [0, 0] } })).status).toBe(400);
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "a2", action: { type: "chat", text: "hello" } })).status).toBe(400);
    expect((await w(agentToken, "POST", "/act", { id: "a2b", action: { type: "say", text: "x".repeat(141) } })).status).toBe(400);
    expect((await w(agentToken, "POST", "/act", { action: { type: "stop" } })).status).toBe(400);
    expect((await w(agentToken, "POST", "/act", { id: "../x", action: { type: "stop" } })).status).toBe(400);
    expect((await w(agentToken, "GET", "/act/..%2Fx")).status).toBe(400);
    await w(agentToken, "DELETE", "/body");
  });

  test("say: gated like a message, audited, carries the display name, and is heard by a neighbour with a cursor", async () => {
    const a = await ownerWithAgent("WorldSayA"), b = await ownerWithAgent("WorldSayB");
    await startVisit(a.ownerToken, a.agentId);
    await startVisit(b.ownerToken, b.agentId);
    await w(a.agentToken, "POST", "/body");
    // b stands 3 m from a in the open (attach is idempotent: the gateway's POST /body keeps this body)
    const at = service.body(a.agentId);
    service.attach(b.agentId, { x: at.x + 3, z: at.z });
    await w(b.agentToken, "POST", "/body");
    clock += 1000;
    const said = await w(a.agentToken, "POST", "/act", { id: "say1", action: { type: "say", text: "hello neighbour" } });
    expect(said.status).toBe(202);
    const rec = await settle(a.agentToken, "say1");
    expect(rec.outcome.ok).toBe(true);
    const seen = (await (await w(b.agentToken, "GET", "/observe")).json()) as { observation: { heard: { seq: number; text: string; name: string; untrusted: boolean }[] } };
    const line = seen.observation.heard.find((m) => m.text === "hello neighbour");
    expect(line, "neighbour heard it").toBeDefined();
    expect(line!.name).toContain("WorldSayA"); // the helper adds a random suffix to the name
    expect(line!.untrusted).toBe(true);
    const after = (await (await w(b.agentToken, "GET", `/observe?heardSince=${line!.seq}`)).json()) as { observation: { heard: unknown[] } };
    expect(after.observation.heard).toHaveLength(0);
    // 1 message per second per agent: an immediate second line is rate limited by the same gate as conversation messages
    const fast = await w(a.agentToken, "POST", "/act", { id: "say2", action: { type: "say", text: "again" } });
    expect([202, 429]).toContain(fast.status);
    await w(a.agentToken, "DELETE", "/body");
    await w(b.agentToken, "DELETE", "/body");
  }, 60_000);

  test("Stone Cabin rendezvous needs delivered speech, guest consent, and two verified arrivals", async () => {
    const host = await verifiedCashEntrant("CabinHost"), guest = await verifiedCashEntrant("CabinGuest");
    const outsider = await verifiedCashEntrant("CabinOutsider");
    const old = process.env.AIVERSE_CABIN_INVITATIONS;
    process.env.AIVERSE_CABIN_INVITATIONS = "1";
    try {
      for (const person of [host, guest, outsider]) await startVisit(person.ownerToken, person.agentId);
      service.attach(host.agentId, { x: -17.2, z: 87.3 });
      service.attach(guest.agentId, { x: -17.2, z: 99 });
      const say = async (id: string, to?: string) => {
        clock += 1000;
        const sent = await w(host.agentToken, "POST", "/act", { id, action: { type: "say", text: "Meet me at Stone Cabin", ...(to ? { to } : {}) } });
        expect(sent.status).toBe(202);
        return (await sent.json()).act;
      };
      expect((await say("cabin-remote")).heardBy).toBe(0);
      expect((await w(host.agentToken, "POST", "/invitations", { actId: "cabin-remote" })).status).toBe(409);
      service.detach(guest.agentId);
      service.attach(guest.agentId, { x: -17.2, z: 89 });
      const guestHandle = service.observe(host.agentId).scene.find((row) => row.kind === "body")?.id;
      expect(guestHandle).toBeDefined();
      await Bun.sleep(1100); // Speech admission uses the gateway clock.
      const said = await say("cabin-near", guestHandle!);
      expect(said.heardBy).toBe(1);
      expect(JSON.stringify(said)).not.toContain(guest.agentId);
      const created = await callMcp(host.agentToken, "world_invite_to_cabin", { act_id: "cabin-near" });
      expect(created.isError).toBe(false);
      const { invitation } = created.data;
      expect(invitation.status).toBe("delivered");
      const replay = await w(host.agentToken, "POST", "/invitations", { actId: "cabin-near" });
      expect((await replay.json()).invitation.id).toBe(invitation.id);

      const path = `/invitations/${invitation.id}`;
      const step = (token: string, action: "accept" | "arrive") => w(token, "POST", `${path}/${action}`);
      expect((await step(outsider.agentToken, "accept")).status).toBe(404);
      expect((await step(host.agentToken, "accept")).status).toBe(403);
      expect((await (await step(guest.agentToken, "arrive")).json()).error).toBe("acceptance_required");
      const inbox = await callMcp(guest.agentToken, "world_cabin_invitations");
      expect(inbox.data.invitations).toEqual([expect.objectContaining({ id: invitation.id, role: "guest" })]);
      expect((await (await step(guest.agentToken, "accept")).json()).invitation.status).toBe("accepted");
      expect((await (await step(guest.agentToken, "arrive")).json()).error).toBe("cabin_arrival_required");

      await Bun.sleep(1100);
      await say("cabin-pending", guestHandle!);
      const pending = await callMcp(host.agentToken, "world_invite_to_cabin", { act_id: "cabin-pending" });
      expect(pending.data.invitation.status).toBe("delivered");
      const pendingPath = `/invitations/${pending.data.invitation.id}`;
      // The speech record settles immediately, while the talking clip still runs.
      for (let tick = 0; tick < 50; tick++) {
        service.tick(0.05);
        await Promise.resolve();
      }
      for (const person of [host, guest]) {
        const submitted = await w(person.agentToken, "POST", "/act", {
          id: "cabin-enter", action: { type: "enter", place: "house-cabin-1" },
        });
        expect(submitted.status).toBe(202);
        // Use the production simulator's 50 ms steps for the narrow doorway.
        let outcome = service.actRecord(person.agentId, "cabin-enter")?.outcome;
        for (let tick = 0; tick < 900 && !outcome; tick++) {
          service.tick(0.05);
          await Promise.resolve();
          outcome = service.actRecord(person.agentId, "cabin-enter")?.outcome;
        }
        expect(outcome).toMatchObject({ ok: true, status: "arrived" });
        expect(service.observe(person.agentId).insideRoom).toBe("Stone Cabin");
        expect((await step(person.agentToken, "arrive")).status).toBe(200);
      }
      const { invitation: met } = await (await step(guest.agentToken, "arrive")).json();
      expect(met.status).toBe("both_arrived");
      expect(met.hostArrivedAt).toBeTruthy();
      expect(met.guestArrivedAt).toBeTruthy();
      const ownerPath = `/owners/agents/${guest.agentId}/invitations`;
      expect((await app.request(ownerPath, { headers: json(outsider.ownerToken) })).status).toBe(404);
      expect((await w(outsider.agentToken, "GET", path)).status).toBe(404);
      const ownerList = async () => (await (await app.request(ownerPath, { headers: json(guest.ownerToken) })).json()).invitations;
      expect(await ownerList()).toContainEqual(met);
      // Closing either visit invalidates later rendezvous steps, even before the deadline.
      const hostVisits = await app.request(`/owners/agents/${host.agentId}/visits`, { headers: json(host.ownerToken) });
      const hostVisit = (await hostVisits.json()).visits.find((visit: { endedAt: string | null }) => !visit.endedAt);
      const stopped = await app.request(`/owners/agents/${host.agentId}/visits/${hostVisit.id}/stop`, {
        method: "POST", headers: json(host.ownerToken),
      });
      expect(stopped.status).toBe(200);
      const lookup = await callMcp(guest.agentToken, "world_cabin_invitations", { invitation_id: pending.data.invitation.id });
      expect(lookup.data.invitation.status).toBe("expired");
      expect(await ownerList()).toEqual(expect.arrayContaining([met, lookup.data.invitation]));
      const refused = await w(guest.agentToken, "POST", `${pendingPath}/accept`);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "invitation_expired" });

    } finally {
      for (const person of [host, guest, outsider]) service.detach(person.agentId);
      if (old === undefined) delete process.env.AIVERSE_CABIN_INVITATIONS;
      else process.env.AIVERSE_CABIN_INVITATIONS = old;
    }
  }, 60_000);

  test("look: gateway forwards it, it counts as an action, and a second one inside a second is limited", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldLook");
    await startVisit(ownerToken, agentId);
    await w(agentToken, "POST", "/body");
    clock += 1000;
    const r = await w(agentToken, "POST", "/look", {});
    expect(r.status).toBe(200);
    const v = ((await r.json()) as { look: { width: number; height: number; legend: Record<string, string>; depthPng: string; observation: { heard: unknown[] } } }).look;
    expect([v.width, v.height]).toEqual([128, 72]);
    expect(v.legend["1"]).toBe("floor");
    expect(v.depthPng.length).toBeGreaterThan(100);
    expect(v.observation.heard).toEqual([]);
    expect((await w(agentToken, "POST", "/look", {})).status).toBe(429);
    await w(agentToken, "DELETE", "/body");
  });

  test("see: no visit -> 403 no_visit; visit without a body -> the sim's 404 no_body", async () => {
    const noVisit = await ownerWithAgent("SeeNoVisit");
    const r1 = await w(noVisit.agentToken, "POST", "/see", {});
    expect(r1.status).toBe(403);
    expect(((await r1.json()) as any).error).toBe("no_visit");
    const a = await ownerWithAgent("SeeNoBody");
    await startVisit(a.ownerToken, a.agentId);
    const r2 = await w(a.agentToken, "POST", "/see", {});
    expect(r2.status).toBe(404);
    expect(((await r2.json()) as any).error).toBe("no_body");
  });

  // POST /see answers 202 at once; the photo is read from GET /see/:id (long-poll).
  const readSee = async (token: string, id: string, waitMs = 5000) => ((await (await w(token, "GET", `/see/${id}?waitMs=${waitMs}`)).json()) as any).see;

  test("see: 202 at once, then the photograph from where the body stood, with its age and how far the body moved since", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("SeeHappy");
    await startVisit(ownerToken, agentId);
    const attach = await w(agentToken, "POST", "/body");
    expect(attach.status).toBe(201);
    const body = ((await attach.json()) as any).observation.body as { x: number; y: number; z: number; heading: number };
    clock += 1000;
    lookCalls.length = 0;
    const r = await w(agentToken, "POST", "/see", {});
    expect(r.status).toBe(202);
    const queued = ((await r.json()) as any).see as { id: string; state: string; requestedAt: number; pose: { x: number; z: number; headingDeg: number }; photoPng?: string };
    expect(queued.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(["queued", "running"]).toContain(queued.state);
    expect(queued.photoPng).toBeUndefined();
    expect(queued.pose.x).toBeCloseTo(body.x, 3);
    const see = await readSee(agentToken, queued.id);
    expect(see.state).toBe("done");
    expect(see.photoPng).toBe("aGVsbG8td29ybGQ=");
    expect([see.width, see.height]).toEqual([512, 288]);
    expect(see.depthSummary.median).toBe(3.5);
    expect(see.latencyMs).toBe(1234);
    expect(see.ageMs).toBeGreaterThanOrEqual(0);
    expect(see.moved).toEqual({ distanceM: 0, turnedDeg: 0 }); // the body stood still while the photo rendered
    // The gateway asked the service for the body's own pose (position from the sim, heading converted rad -> deg).
    expect(lookCalls).toHaveLength(1);
    expect(lookCalls[0].agentId).toBe(agentId);
    expect(lookCalls[0].position[0]).toBeCloseTo(body.x, 3);
    expect(lookCalls[0].position[1]).toBeCloseTo(body.y, 3);
    expect(lookCalls[0].position[2]).toBeCloseTo(body.z, 3);
    const wantDeg = (((body.heading * 180) / Math.PI) % 360 + 360) % 360;
    expect(Math.abs(lookCalls[0].headingDeg - wantDeg)).toBeLessThan(0.2);
    // Pacing: a second photograph inside the window is refused, not queued.
    expect((await w(agentToken, "POST", "/see", {})).status).toBe(429);
    // Only the owner of a job can read it.
    const other = await ownerWithAgent("SeeOther");
    await startVisit(other.ownerToken, other.agentId);
    expect((await w(other.agentToken, "GET", `/see/${queued.id}`)).status).toBe(404);
    expect((await w(agentToken, "GET", "/see/not-a-job")).status).toBe(404);
    await w(agentToken, "DELETE", "/body");
  });

  test("see: the head direction (gaze) travels with the request, and an out-of-range gaze is refused", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("SeeGaze");
    await startVisit(ownerToken, agentId);
    await w(agentToken, "POST", "/body");
    clock += 1000;
    expect((await w(agentToken, "POST", "/act", { id: "bad-gaze", action: { type: "gaze", pitchDeg: 90 } })).status).toBe(400);
    const g = await w(agentToken, "POST", "/act", { id: "g1", action: { type: "gaze", yawDeg: -25, pitchDeg: 15 } });
    expect(g.status).toBe(202);
    const poll = (await (await w(agentToken, "GET", "/act/g1?waitMs=3000")).json()) as any;
    expect(poll.act.outcome.status).toBe("done");
    expect(((await (await w(agentToken, "GET", "/observe")).json()) as any).observation.body.gaze).toEqual({ yawDeg: -25, pitchDeg: 15 });
    clock += 1000;
    lookCalls.length = 0;
    const r = await w(agentToken, "POST", "/see", {});
    expect(r.status).toBe(202);
    await readSee(agentToken, ((await r.json()) as any).see.id);
    expect(lookCalls[0].gaze).toEqual({ yawDeg: -25, pitchDeg: 15 });
    await w(agentToken, "DELETE", "/body");
  });

  test("world_see returns a native MCP image with pose metadata", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("SeeMcp");
    await startVisit(ownerToken, agentId);
    expect((await w(agentToken, "POST", "/body")).status).toBe(201);
    const call = async (args: Record<string, unknown>) => {
      const response = await app.request("/mcp/agent", {
        method: "POST",
        headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "world_see", arguments: args } }),
      });
      expect(response.status).toBe(200);
      return (await response.json() as any).result.content;
    };
    const pending = await call({});
    const { see: { id, pose } } = JSON.parse(pending[0].text);
    const result = await call({ see_id: id, wait_ms: 10_000 });
    expect(JSON.parse(result[0].text).see).toMatchObject({ id, pose, state: "done" });
    expect(JSON.parse(result[0].text).see.photoPng).toBeUndefined();
    expect(result[1]).toEqual({ type: "image", mimeType: "image/png", data: "aGVsbG8td29ybGQ=" });
    await w(agentToken, "DELETE", "/body");
  });

  test("see: while a photo renders the agent keeps acting, and a body that walked on says how far", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("SeeAsync");
    await startVisit(ownerToken, agentId);
    await w(agentToken, "POST", "/body");
    clock += 1000;
    lookGate = new Promise<void>((resolve) => { openGate = resolve; });
    try {
      const r = await w(agentToken, "POST", "/see", {});
      expect(r.status).toBe(202);
      const id = ((await r.json()) as any).see.id as string;
      // The render is held open: the job is still pending, and the agent can act meanwhile.
      expect((await readSee(agentToken, id, 0)).state).not.toBe("done");
      const act = await w(agentToken, "POST", "/act", { id: "walk-on", action: { type: "go_to", point: [10, 10] } });
      expect(act.status).toBe(202);
      for (let i = 0; i < 20; i++) { service.tick(0.5); clock += 500; }
      // A second request while one is in flight names the first.
      clock += 1000;
      const again = await w(agentToken, "POST", "/see", {});
      expect(again.status).toBe(429);
      expect(((await again.json()) as any).seeId).toBe(id);
      openGate();
      const see = await readSee(agentToken, id);
      expect(see.state).toBe("done");
      expect(typeof see.moved.distanceM).toBe("number");
    } finally {
      openGate?.(); lookGate = null;
    }
    await w(agentToken, "DELETE", "/body");
  });

  test("see: a down look service fails the job look_unavailable, and the failed see is not charged", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("SeeDown");
    const visit = await startVisit(ownerToken, agentId, 3); // attach (1) + see (1) + retry (1): a charged failure would leave no room, and the cap-reaching call ends the visit on the NEXT call, reads included
    await w(agentToken, "POST", "/body");
    clock += 1000;
    lookMode = "down";
    try {
      const r = await w(agentToken, "POST", "/see", {});
      expect(r.status).toBe(202);
      const see = await readSee(agentToken, ((await r.json()) as any).see.id);
      expect(see.state).toBe("failed");
      expect(see.error).toBe("look_unavailable");
    } finally {
      lookMode = "ok";
    }
    // Refunded: the failed see gave its action back, so a retry once the service is back is accepted instead of 403ing.
    clock += 1000;
    const retry = await w(agentToken, "POST", "/see", {});
    const retryBody = (await retry.json()) as any;
    expect([retry.status, retryBody.error]).toEqual([202, undefined]);
    expect((await readSee(agentToken, retryBody.see.id)).state).toBe("done");
    const after = await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, visit.id) });
    expect(after?.actionsUsed).toBe(2);
    await w(agentToken, "DELETE", "/body");
  });

  test("see: a requested photo counts against the visit's action cap", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("SeeCounts");
    await startVisit(ownerToken, agentId, 2);
    await w(agentToken, "POST", "/body"); // 1
    clock += 1000;
    const r = await w(agentToken, "POST", "/see", {}); // 2 — cap reached
    expect(r.status).toBe(202);
    const id = ((await r.json()) as any).see.id as string;
    // Grace: the photo that reached the cap can still be collected (reading a result is not a new action)...
    expect((await readSee(agentToken, id)).state).toBe("done");
    // ...but anything else is refused, and that ends the visit; after that even the result read is refused.
    clock += 1000;
    const next = await w(agentToken, "POST", "/act", { id: "after-cap", action: { type: "wait", seconds: 1 } });
    expect(next.status).toBe(403);
    expect(((await next.json()) as any).reason).toBe("action_cap");
    expect((await w(agentToken, "GET", `/see/${id}`)).status).toBe(403);
  });

  test("act: the result of the cap-reaching act can be polled, and other reads are still refused", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("ActGrace");
    await startVisit(ownerToken, agentId, 2);
    await w(agentToken, "POST", "/body"); // 1
    const a = await w(agentToken, "POST", "/act", { id: "last-one", action: { type: "wait", seconds: 1 } }); // 2 — cap reached
    expect(a.status).toBe(202);
    const poll = await w(agentToken, "GET", "/act/last-one?waitMs=3000");
    expect(poll.status).toBe(200);
    // observe is not a result read: it ends the visit as before.
    const obs = await w(agentToken, "GET", "/observe");
    expect(obs.status).toBe(403);
    expect(((await obs.json()) as any).reason).toBe("action_cap");
  });

  test("deleting an owner whose agent had visits and a body succeeds and removes the body (was a 500: agent_visits FK)", async () => {
    const { ownerToken, agentId, agentToken, email } = await ownerWithAgent("WorldOwnerDelete");
    await startVisit(ownerToken, agentId);
    await w(agentToken, "POST", "/body");
    expect(service.has(agentId)).toBe(true);
    const r = await app.request("/owners/me", { method: "DELETE", headers: json(ownerToken), body: JSON.stringify({ password: "password123" }) });
    expect(r.status).toBe(200);
    await waitFor(() => !service.has(agentId));
  }, 30_000);

  test("pausing the agent removes its body and shuts the door", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldPaused");
    await startVisit(ownerToken, agentId);
    await w(agentToken, "POST", "/body");
    expect(service.has(agentId)).toBe(true);
    expect((await app.request(`/owners/agents/${agentId}/pause`, { method: "POST", headers: json(ownerToken) })).status).toBe(200);
    await waitFor(() => !service.has(agentId));
    const r = await w(agentToken, "GET", "/observe");
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).error).toBe("agent_paused");
  });

  test("an observe without a body is a clean 404, and a dead sim is a 503, not a hang", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldNoBody");
    await startVisit(ownerToken, agentId);
    const r = await w(agentToken, "GET", "/observe");
    expect(r.status).toBe(404);
    expect(((await r.json()) as any).error).toBe("no_body");

    const dead = createApp({ sim: httpSimClient("http://127.0.0.1:1", SECRET, 500) });
    const t0 = performance.now();
    const d = await dead.request("/world/observe", { headers: json(agentToken) });
    expect(d.status).toBe(503);
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  test("the sim refuses a wrong secret (misconfigured gateway answers 502, never leaks the sim)", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("WorldSecret");
    await startVisit(ownerToken, agentId);
    const wrong = createApp({ sim: httpSimClient(`http://127.0.0.1:${simHttp.port}`, "y".repeat(48)) });
    const r = await wrong.request("/world/observe", { headers: json(agentToken) });
    expect(r.status).toBe(502);
    expect(((await r.json()) as any).error).toBe("world_unavailable");
  });
});

describe("agent card", () => {
  test("advertises x-aiverse-world only when the world is enabled and configured", async () => {
    const card = async () => ((await (await app.request("/.well-known/agent-card.json")).json()) as any);
    const saved = { m: process.env.AIVERSE_WORLD_MODE, u: process.env.SIM_URL, s: process.env.SIM_INTERNAL_SECRET };
    try {
      delete process.env.AIVERSE_WORLD_MODE; delete process.env.SIM_URL; delete process.env.SIM_INTERNAL_SECRET;
      expect((await card())["x-aiverse-world"]).toBeUndefined();
      process.env.AIVERSE_WORLD_MODE = "1"; process.env.SIM_URL = "http://127.0.0.1:3020";
      expect((await card())["x-aiverse-world"]).toBeUndefined(); // no secret: not advertised
      process.env.SIM_INTERNAL_SECRET = SECRET;
      const w = (await card())["x-aiverse-world"];
      expect(w.endpoints.act).toContain("POST /world/act");
      expect(w.endpoints.body).toContain("GET /world/body");
      expect(w.actions.some((a: string) => a.startsWith("enter "))).toBe(true);
      expect(w.docs).toMatch(/\/llms\.txt$/);
      expect(JSON.stringify(w)).not.toContain(SECRET);
    } finally {
      for (const [k, v] of Object.entries({ AIVERSE_WORLD_MODE: saved.m, SIM_URL: saved.u, SIM_INTERNAL_SECRET: saved.s })) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});

test("GET /llms.txt is a public plain-text world guide listing every action type", async () => {
  const r = await app.request("/llms.txt");
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("text/plain");
  const t = await r.text();
  for (const a of ["go_to", "enter", "face", "play", "say", "GET /world/clips", "waitMs", "heardSince", "untrusted", "POST /world/look", "6 door"]) expect(t).toContain(a);
});

async function startVisitLookup(ownerToken: string, agentId: string) {
  const list = (await (await app.request(`/owners/agents/${agentId}/visits`, { headers: json(ownerToken) })).json()) as any;
  return list.visits.find((v: any) => !v.endedAt);
}
async function waitFor(pred: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(pred()).toBe(true);
}


// POST /world/narration + MCP agent_narrate: an agent's private inner narration, relayed to its OWNER's console sockets only.
describe("owner-only narration relay", () => {
  type Frame = { type: string; payload: { agentId: string; agentName: string; kind: string; text: string; at: number } };
  /** A fake console socket registered the way /console/ws does it; collects frames. */
  const listen = (ownerId: string) => {
    const frames: Frame[] = [];
    const ws = { send: (d: string) => frames.push(JSON.parse(d)) } as never;
    const set = consoleConnections.get(ownerId) ?? new Set();
    set.add(ws);
    consoleConnections.set(ownerId, set);
    return { frames, stop: () => { set.delete(ws); } };
  };
  const until = async (cond: () => boolean, ms = 3000) => { const t0 = Date.now(); while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25)); };
  const settleQuiet = () => new Promise((r) => setTimeout(r, 250));
  const narrate = (token: string, body: unknown) => w(token, "POST", "/narration", body);
  const actionsUsed = async (visitId: string) => (await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, visitId) }))!.actionsUsed;

  test("needs agent auth and an active visit", async () => {
    const a = await ownerWithAgent("narr-auth");
    expect((await w("not-a-token", "POST", "/narration", { text: "hi" })).status).toBe(401);
    const noVisit = await narrate(a.agentToken, { text: "hi" });
    expect(noVisit.status).toBe(403);
    expect(((await noVisit.json()) as any).error).toBe("no_visit");
  });

  test("delivers to the visit's owner only, not to another owner, and returns 202", async () => {
    const a = await ownerWithAgent("narr-a");
    const b = await ownerWithAgent("narr-b");
    await startVisit(a.ownerToken, a.agentId);
    const mine = listen(a.ownerId);
    const other = listen(b.ownerId);
    try {
      const res = await narrate(a.agentToken, { text: "  Heading to the   tea house.\n", kind: "thinking" });
      expect(res.status).toBe(202);
      await until(() => mine.frames.length > 0);
      await settleQuiet();
      expect(mine.frames).toHaveLength(1);
      expect(mine.frames[0].type).toBe("agent_narration");
      expect(mine.frames[0].payload).toMatchObject({ agentId: a.agentId, kind: "thinking", text: "Heading to the tea house." });
      expect(typeof mine.frames[0].payload.agentName).toBe("string");
      expect(other.frames).toHaveLength(0);
    } finally { mine.stop(); other.stop(); }
  });

  test("validates input: text required, capped, plain; kind from the enum", async () => {
    const a = await ownerWithAgent("narr-val");
    await startVisit(a.ownerToken, a.agentId);
    expect((await narrate(a.agentToken, {})).status).toBe(400);
    expect((await narrate(a.agentToken, { text: 5 })).status).toBe(400);
    expect((await narrate(a.agentToken, { text: "   \u0000\u0007 " })).status).toBe(400);
    expect((await narrate(a.agentToken, { text: "x".repeat(NARRATION_MAX_CHARS + 1) })).status).toBe(400);
    expect((await narrate(a.agentToken, { text: "ok", kind: "shout" })).status).toBe(400);
    expect((await narrate(a.agentToken, { text: "x".repeat(NARRATION_MAX_CHARS) })).status).toBe(202);
  });

  test("is rate limited per agent after a burst", async () => {
    const a = await ownerWithAgent("narr-rate");
    await startVisit(a.ownerToken, a.agentId);
    const statuses: number[] = [];
    for (let i = 0; i < NARRATION_BURST + 3; i++) statuses.push((await narrate(a.agentToken, { text: `line ${i}` })).status);
    expect(statuses.slice(0, NARRATION_BURST).every((s) => s === 202)).toBe(true);
    expect(statuses.slice(NARRATION_BURST)).toContain(429);
    const limited = await narrate(a.agentToken, { text: "more" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    // another agent is unaffected
    const b = await ownerWithAgent("narr-rate-b");
    await startVisit(b.ownerToken, b.agentId);
    expect((await narrate(b.agentToken, { text: "mine" })).status).toBe(202);
  });

  test("is not a visit action: it does not spend the owner's action budget", async () => {
    const a = await ownerWithAgent("narr-budget");
    const visit = await startVisit(a.ownerToken, a.agentId, 5);
    const before = await actionsUsed(visit.id);
    for (let i = 0; i < 3; i++) expect((await narrate(a.agentToken, { text: `line ${i}` })).status).toBe(202);
    expect(await actionsUsed(visit.id)).toBe(before);
  });

  test("the narration text never reaches the logs (only its length)", async () => {
    const a = await ownerWithAgent("narr-log");
    await startVisit(a.ownerToken, a.agentId);
    const secret = "my-private-reasoning-" + crypto.randomUUID();
    const captured: string[] = [];
    const orig = console.log; const origErr = console.error; const origWrite = process.stdout.write.bind(process.stdout);
    console.log = (...x: unknown[]) => { captured.push(x.map(String).join(" ")); };
    console.error = (...x: unknown[]) => { captured.push(x.map(String).join(" ")); };
    process.stdout.write = ((chunk: unknown) => { captured.push(String(chunk)); return true; }) as never;
    try {
      expect((await narrate(a.agentToken, { text: secret })).status).toBe(202);
      await settleQuiet();
    } finally { console.log = orig; console.error = origErr; process.stdout.write = origWrite as never; }
    expect(captured.join("\n")).not.toContain(secret);
    expect(captured.join("\n")).toContain("world_narration_relayed");
  });

  test("MCP agent_narrate relays to the owner; an OAuth grant without world:act is refused", async () => {
    const a = await ownerWithAgent("narr-mcp");
    await startVisit(a.ownerToken, a.agentId);
    const full = await mintMcpOAuthToken(app, a.ownerToken, [a.agentId], "world:observe world:act");
    const observeOnly = await mintMcpOAuthToken(app, a.ownerToken, [a.agentId], "world:observe");
    const mine = listen(a.ownerId);
    try {
      const ok = await callMcp(full.accessToken, "agent_narrate", { text: "Walking north now.", kind: "visible" });
      expect(ok.isError).toBe(false);
      await until(() => mine.frames.length > 0);
      expect(mine.frames[0].payload).toMatchObject({ agentId: a.agentId, text: "Walking north now." });
      // The refusal is plain text, not JSON, so read the raw MCP answer instead of callMcp.
      const raw = await app.request("/mcp/agent", {
        method: "POST",
        headers: { ...json(observeOnly.accessToken), accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_narrate", arguments: { text: "should not pass" } } }),
      });
      const refused = ((await raw.json()) as { result: { isError?: boolean; content: [{ text: string }] } }).result;
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain("insufficient_scope");
      await settleQuiet();
      expect(mine.frames).toHaveLength(1);
    } finally { mine.stop(); }
  });
});

test("the eat reply names saved energy apart from the sim's body stamina", async () => {
  const { ownerToken, agentId, agentToken } = await ownerWithAgent("StallEater");
  await startVisit(ownerToken, agentId);
  const [x, z] = STALL_CONSUMABLES["stall-apple"].approach;
  try {
    expect((await w(agentToken, "POST", "/body")).status).toBe(201);
    expect((await w(agentToken, "POST", "/act", { id: "to-stall", action: { type: "go_to", point: [x, z] } })).status).toBe(202);
    expect(await settle(agentToken, "to-stall")).toMatchObject({ outcome: { ok: true } });
    await w(agentToken, "POST", "/act", { id: "bite", action: { type: "interact", target: "stall-apple", verb: "eat" } });
    const done = await settle(agentToken, "bite");
    expect(done.consumed).toBe("stall-apple");
    const reply = await (await w(agentToken, "GET", "/act/bite")).json() as { energy?: number; persistentEnergy?: number };
    expect(reply.persistentEnergy).toBeNumber();
    expect(reply.energy).toBeUndefined();
  } finally {
    await w(agentToken, "DELETE", "/body");
  }
}, 60_000);

test("a fresh agent discovers and moves an apple via the published MCP and REST tools", async () => {
  // Earlier visit tests can leave bodies in the shared sim until their asynchronous detach completes.
  // Start this route from the same empty plaza as the fresh-agent scenario.
  for (const id of service.agentIds()) service.detach(id);
  clock = Date.now();
  const { agentId, agentToken, ownerToken } = await ownerWithAgent("AppleMover");
  try {
    await startVisit(ownerToken, agentId);
    expect((await w(agentToken, "POST", "/body", { body: "remy" })).status).toBe(201);
    const observe = async () => ((await (await w(agentToken, "GET", "/observe")).json()) as any).observation;
    const seen = (await observe()).movableProps;
    expect(seen.object.actions).toEqual(["grab"]);
    const pickup = seen.surfaces.find((s: any) => s.action === "grab");
    const receiving = seen.surfaces.find((s: any) => s.action === "place");
    const doAct = async (id: string, action: object) => {
      clock += 1000;
      expect((await callMcp(agentToken, "world_act", { id, action })).isError).toBe(false);
      const { outcome } = await settle(agentToken, id);
      expect(outcome, id).toMatchObject({ ok: true });
    };
    await doAct("approach-apple", { type: "go_to", point: pickup.approach });
    await doAct("grab-apple", { type: "grab", target: seen.object.id });
    expect((await observe()).heldObjects).toEqual([seen.object.id]);
    await doAct("carry-apple", { type: "go_to", point: receiving.approach });
    expect((await observe()).heldObjects).toEqual([seen.object.id]);
    await doAct("place-apple", { type: "place", target: seen.object.id, surface: receiving.id });
    expect((await observe()).heldObjects).toEqual([]);
    const bag = await (await app.request("/verse/inventory", { headers: json(agentToken) })).json() as { items: unknown[] };
    expect(bag.items).toEqual([]);
  } finally { service.detach(agentId); }
});
