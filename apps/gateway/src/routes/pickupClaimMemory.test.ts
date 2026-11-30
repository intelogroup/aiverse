import { describe, expect, test, afterAll } from "bun:test";
import { MARKET_HALL_SAMPLE } from "@aiverse/shared/marketHall";
import { createApp } from "../app";
import type { SimClient } from "../world/simClient";

// B3 claim patch — acceptance tests (written before the implementation;
// hash-pinned at build time). Phase 0 B3 (SOAK-FIX-PHASE0-2026-11-28.md)
// proved the shapes against a local prototype; these tests pin them as
// product behavior:
//   - the gateway remembers each settled, successful interact per
//     (agent, target) in Redis, so POST /world/pickup can recover the act
//     id when the client lost it (the soak's 37 driver-side bounces);
//   - pickupId resolves by id OR exact display name (the soak's 12
//     enum rejections);
//   - actId is optional at REST and at the MCP tool;
//   - EVERY existing proof check is unchanged: fabricated act ids,
//     wrong-target acts, another agent's interact, and claims with no
//     interact at all still 403.

const PRIOR_VERSE_PROGRESS = process.env.AIVERSE_VERSE_PROGRESS;
process.env.AIVERSE_VERSE_PROGRESS = "1";
afterAll(() => {
  if (PRIOR_VERSE_PROGRESS === undefined) delete process.env.AIVERSE_VERSE_PROGRESS;
  else process.env.AIVERSE_VERSE_PROGRESS = PRIOR_VERSE_PROGRESS;
});

const SAMPLE_ID = MARKET_HALL_SAMPLE.id; // per-agent pickup
const SAMPLE_NAME = MARKET_HALL_SAMPLE.name;
const SAMPLE_POSE = { x: MARKET_HALL_SAMPLE.stand[0], y: MARKET_HALL_SAMPLE.floorY, z: MARKET_HALL_SAMPLE.stand[1] };
const JAR_ID = "stone-cabin-tea-jar";
const JAR_POSE = { x: -19, y: 0.48, z: 84 };
const POSES: Record<string, { x: number; y: number; z: number }> = {
  [SAMPLE_ID]: SAMPLE_POSE,
  [JAR_ID]: JAR_POSE,
};

const fakeBodies = new Map<string, Map<string, any>>();
const fakeObservation = () => ({
  t: 0,
  body: { figure: "remy", x: SAMPLE_POSE.x, z: SAMPLE_POSE.z, heading: 0, posture: "standing" },
  nearestPlace: null,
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
        const record = b.action?.type === "interact" && POSES[b.action.target]
          ? { id: b.id, action: b.action, state: "settled", outcome: { ok: true, status: "done", target: b.action.target }, interactionPose: POSES[b.action.target] }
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
  return { "content-type": "application/json", "x-forwarded-for": "198.51.100.33", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

async function ownerWithAgent(name: string) {
  const email = `b3claim-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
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

const w = (token: string, method: string, path: string, body?: unknown) =>
  app.request(`/world${path}`, { method, headers: json(token), body: body === undefined ? undefined : JSON.stringify(body) });

let rpcId = 0;
async function callMcp(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.request("/mcp/agent", {
    method: "POST",
    headers: { ...json(token), accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const { result } = (await res.json()) as any;
  return { isError: result.isError ?? false, data: JSON.parse(result.content[0].text) };
}

/** Attach, run one settled interact on `target`, and read the act back
 *  through the gateway (the read is what the gateway remembers). */
async function interactAndReadBack(o: { session: string; agentId: string; agentToken: string }, actId: string, target: string) {
  await startVisit(o.session, o.agentId);
  expect((await w(o.agentToken, "POST", "/body", {})).status).toBe(201);
  expect((await w(o.agentToken, "POST", "/act", { id: actId, action: { type: "interact", target } })).status).toBe(202);
  const read = await w(o.agentToken, "GET", `/act/${actId}`);
  expect(read.status).toBe(200);
  expect(((await read.json()) as any).act.state).toBe("settled");
}

describe("B3 claim patch: remembered interacts + name resolution", () => {
  test("control: interact -> claim with id + act id pays (unchanged path)", async () => {
    const o = await ownerWithAgent("CtlBot");
    await interactAndReadBack(o, "ctl-interact", SAMPLE_ID);
    const claim = await w(o.agentToken, "POST", "/pickup", { actId: "ctl-interact", pickupId: SAMPLE_ID });
    expect(claim.status).toBe(200);
    const { reward } = (await claim.json()) as any;
    expect(reward.credits).toBe(1);
    expect(reward.itemId).toBeTruthy();
  });

  test("S1: fabricated act id, no interact -> 403 interact_with_pickup_first", async () => {
    const o = await ownerWithAgent("FabBot");
    await startVisit(o.session, o.agentId);
    const claim = await w(o.agentToken, "POST", "/pickup", { actId: "fabricated-act", pickupId: SAMPLE_ID });
    expect(claim.status).toBe(403);
    expect(((await claim.json()) as any).error).toBe("interact_with_pickup_first");
  });

  test("S9: no interact ever, no act id -> 403 (memory invents nothing)", async () => {
    const o = await ownerWithAgent("NeverBot");
    await startVisit(o.session, o.agentId);
    const claim = await w(o.agentToken, "POST", "/pickup", { pickupId: SAMPLE_ID });
    expect(claim.status).toBe(403);
    expect(((await claim.json()) as any).error).toBe("interact_with_pickup_first");
  });

  test("S8+S10: claim from a fresh MCP call, no act id, by display name -> pays", async () => {
    const o = await ownerWithAgent("MemoryBot");
    await interactAndReadBack(o, "mem-interact", SAMPLE_ID);
    const claim = await callMcp(o.agentToken, "world_claim_pickup", { pickup_id: SAMPLE_NAME });
    expect(claim.isError).toBe(false);
    expect(claim.data.reward.credits).toBe(1);
    expect(claim.data.reward.itemId).toBeTruthy();
  });

  test("S2: claim by display name with the act id -> pays", async () => {
    const o = await ownerWithAgent("NameBot");
    await interactAndReadBack(o, "name-interact", SAMPLE_ID);
    const claim = await w(o.agentToken, "POST", "/pickup", { actId: "name-interact", pickupId: SAMPLE_NAME });
    expect(claim.status).toBe(200);
    expect(((await claim.json()) as any).reward.credits).toBe(1);
  });

  test("S7: settled interact for the tea jar does not prove the sample -> 403", async () => {
    const o = await ownerWithAgent("WrongBot");
    await interactAndReadBack(o, "jar-interact", JAR_ID);
    const claim = await w(o.agentToken, "POST", "/pickup", { actId: "jar-interact", pickupId: SAMPLE_ID });
    expect(claim.status).toBe(403);
    expect(((await claim.json()) as any).error).toBe("interact_with_pickup_first");
  });

  test("S11: agent B cannot spend agent A's remembered interact -> 403", async () => {
    const a = await ownerWithAgent("FirstBot");
    await interactAndReadBack(a, "a-interact", SAMPLE_ID);
    const b = await ownerWithAgent("SecondBot");
    await startVisit(b.session, b.agentId);
    const claim = await w(b.agentToken, "POST", "/pickup", { pickupId: SAMPLE_ID });
    expect(claim.status).toBe(403);
    expect(((await claim.json()) as any).error).toBe("interact_with_pickup_first");
  });

  test("unknown pickup name -> 400 invalid_action (not a silent default)", async () => {
    const o = await ownerWithAgent("LostBot");
    await startVisit(o.session, o.agentId);
    const claim = await w(o.agentToken, "POST", "/pickup", { actId: "whatever-act", pickupId: "No Such Pickup" });
    expect(claim.status).toBe(400);
    expect(((await claim.json()) as any).error).toBe("invalid_action");
  });
});
