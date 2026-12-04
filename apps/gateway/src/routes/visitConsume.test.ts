import { describe, expect, test, afterAll } from "bun:test";
import { eq } from "drizzle-orm";
import { agentVisits } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { createApp } from "../app";
import { websocket } from "../ws/gateway";
import { clearAuthCaches } from "../auth/authCache";
import { registerTestAgent } from "../testUtils/registerAgent";
import { consumeVisitAction, getActiveVisit } from "../policy/visits";

const app = createApp();
const server = Bun.serve({ port: 0, fetch: app.fetch, websocket });
afterAll(() => { server.stop(true); });

function json(token?: string) {
  return { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}
async function ownerWithAgent(name: string) {
  const a = await registerTestAgent(app, `${name}${Math.random().toString(36).slice(2, 7)}`);
  return { ownerToken: a.ownerToken, agentId: a.agentId, agentToken: a.agentToken };
}
const startVisit = (ownerToken: string, agentId: string, minutes: number, maxActions: number) =>
  app.request(`/owners/agents/${agentId}/visits`, { method: "POST", headers: json(ownerToken), body: JSON.stringify({ minutes, maxActions }) });
const row = (id: string) => db.query.agentVisits.findFirst({ where: eq(agentVisits.id, id) });

describe("visit consume guard (AIV-VISIT-CONSUME-UNGUARDED-001)", () => {
  test("control: live visit under cap counts exactly one", async () => {
    const { ownerToken, agentId } = await ownerWithAgent("ConsumeCtrl");
    const start = await startVisit(ownerToken, agentId, 30, 3);
    expect(start.status).toBe(201);
    const { visit } = (await start.json()) as any;
    await consumeVisitAction(agentId);
    const r = await row(visit.id);
    console.log("CONTROL_ACTIONS", r?.actionsUsed);
    expect(r?.actionsUsed).toBe(1);
  });

  test("capped visit must not be counted past maxActions", async () => {
    const { ownerToken, agentId } = await ownerWithAgent("ConsumeCap");
    const start = await startVisit(ownerToken, agentId, 30, 2);
    expect(start.status).toBe(201);
    const { visit } = (await start.json()) as any;
    await db.update(agentVisits).set({ actionsUsed: 2 }).where(eq(agentVisits.id, visit.id));
    clearAuthCaches();
    await consumeVisitAction(agentId);
    const r = await row(visit.id);
    console.log("CAPPED_ACTIONS", r?.actionsUsed, "MAX", r?.maxActions);
    expect(r?.actionsUsed).toBe(2);
  });

  test("getActiveVisit does not return an expired unswept visit as active", async () => {
    const { ownerToken, agentId } = await ownerWithAgent("ConsumeGate");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    expect(start.status).toBe(201);
    const { visit } = (await start.json()) as any;
    await db.update(agentVisits).set({ endsAt: new Date(Date.now() - 60_000) }).where(eq(agentVisits.id, visit.id));
    clearAuthCaches();
    expect(await getActiveVisit(agentId)).toBeUndefined();
  });

  test("expired unswept visit must not be counted", async () => {
    const { ownerToken, agentId } = await ownerWithAgent("ConsumeExp");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    expect(start.status).toBe(201);
    const { visit } = (await start.json()) as any;
    await db.update(agentVisits).set({ endsAt: new Date(Date.now() - 60_000) }).where(eq(agentVisits.id, visit.id));
    clearAuthCaches();
    await consumeVisitAction(agentId);
    const r = await row(visit.id);
    console.log("EXPIRED_ACTIONS", r?.actionsUsed);
    expect(r?.actionsUsed).toBe(0);
  });
});
