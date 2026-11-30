import { describe, expect, test } from "bun:test";
import { verseAgentState } from "@aiverse/shared/schema";
import { createApp } from "../app";
import { db } from "../db/client";
import type { SimClient } from "../world/simClient";
import { EXHAUSTION_LINE, EXHAUSTION_MAX_ENERGY } from "../world/agentEconomy";

// Exhaustion line — acceptance tests (written before the implementation;
// hash-pinned at build time). Phase 1 T2 proved the line live: at energy
// ≤ 20 the observe context carries "You are exhausted: your energy is
// critical — at zero you cannot move at all. Resting where you stand
// restores energy." and agents rested 10/12 vs 2/12 baseline (Agnes).
// These tests pin the product surface: world_observe carries the line as
// an `exhaustion` field at or below the threshold, and never above it.

const fakeBodies = new Set<string>();
const fakeObservation = () => ({
  t: 0,
  body: { figure: "remy", x: 10, z: 10, heading: 0, posture: "standing" },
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
      fakeBodies.add(b.agentId);
      return Response.json({ observation: fakeObservation() }, { status: 201 });
    }
    if (parts[0] === "bodies" && parts[1]) {
      if (!fakeBodies.has(parts[1])) return Response.json({ error: "no_body", message: "no body: attach one first" }, { status: 404 });
      if (method === "GET" && parts[2] === "observe") return Response.json({ observation: fakeObservation() });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },
};

const app = createApp({ sim: fakeSim });

function json(token?: string) {
  return { "content-type": "application/json", "x-forwarded-for": "198.51.100.31", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

async function ownerWithAgent(name: string) {
  const email = `exhaust-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const reg = await app.request("/owners/register", { method: "POST", headers: json(), body: JSON.stringify({ email, password: "password123" }) });
  expect(reg.status).toBe(201);
  const { token: session } = (await reg.json()) as any;
  const created = await app.request("/owners/agents", { method: "POST", headers: json(session), body: JSON.stringify({ name: `${name}-${Math.random().toString(36).slice(2, 8)}`, capabilities: [] }) });
  expect(created.status).toBe(201);
  const { agent, agentToken } = (await created.json()) as any;
  return { session: session as string, agentId: agent.id as string, agentToken: agentToken as string };
}

const startVisit = async (ownerToken: string, agentId: string) =>
  ((await (await app.request(`/owners/agents/${agentId}/visits`, { method: "POST", headers: json(ownerToken), body: JSON.stringify({ minutes: 30, maxActions: 50 }) })).json()) as any).visit;

let rpcId = 0;
async function mcp(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await app.request("/mcp/agent", {
    method: "POST",
    headers: { ...json(token), accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  return { status: res.status, body: res.status === 200 ? ((await res.json()) as any) : null };
}
const callTool = (token: string, name: string, args: Record<string, unknown> = {}) =>
  mcp(token, "tools/call", { name, arguments: args });
const toolJson = (body: any): any => JSON.parse(body.result.content[0].text as string);

async function setEnergy(agentId: string, energy: number) {
  await db.insert(verseAgentState).values({ agentId, energy })
    .onConflictDoUpdate({ target: verseAgentState.agentId, set: { energy } });
}

async function observeAt(name: string, energy: number) {
  const o = await ownerWithAgent(name);
  await startVisit(o.session, o.agentId);
  await callTool(o.agentToken, "body_attach", {});
  await setEnergy(o.agentId, energy);
  return toolJson((await callTool(o.agentToken, "world_observe", {})).body);
}

describe("exhaustion line in world_observe", () => {
  test("the pinned line is the exact Phase 1 T2 wording", () => {
    expect(EXHAUSTION_LINE).toBe(
      "You are exhausted: your energy is critical — at zero you cannot move at all. Resting where you stand restores energy.",
    );
    expect(EXHAUSTION_MAX_ENERGY).toBe(20);
  });

  test("at critical energy the observe carries the line verbatim", async () => {
    const obs = await observeAt("CritBot", 15);
    expect(obs.self.energy).toBe(15);
    expect(obs.exhaustion).toBe(EXHAUSTION_LINE);
  });

  test("at the threshold boundary (20) the line is present", async () => {
    const obs = await observeAt("EdgeBot", EXHAUSTION_MAX_ENERGY);
    expect(obs.exhaustion).toBe(EXHAUSTION_LINE);
  });

  test("one point above the threshold (21) the line is absent", async () => {
    const obs = await observeAt("FineBot", EXHAUSTION_MAX_ENERGY + 1);
    expect(obs.self.energy).toBe(EXHAUSTION_MAX_ENERGY + 1);
    expect(obs).not.toHaveProperty("exhaustion");
  });

  test("at full energy the line is absent", async () => {
    const obs = await observeAt("FullBot", 100);
    expect(obs).not.toHaveProperty("exhaustion");
  });
});
