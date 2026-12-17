import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { agents, consoleEvents, playerShard } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { redis } from "../redis/client";
import { registerTestAgent } from "../testUtils/registerAgent";
import { agentBodies } from "@aiverse/world-sim/bodies";
import { createApp } from "../app";
import { startVisitIfNoneActive } from "../policy/visits";
import { humanDrives, reportHandback } from "../policy/takeover";
import { sweepVisits } from "../jobs/visits";

process.env.AIVERSE_SHARDS_MODE = "1";
const app = createApp();
const join = (token: string | null, body: unknown) =>
  app.request("/shards/join", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

async function liveShard() {
  const id = `r-${randomUUID().slice(0, 8)}`;
  await redis.sadd("shard:ids", id);
  await redis.set(`shard:host:${id}`, JSON.stringify({ wsUrl: `wss://${id}.test`, draining: false }), "EX", 60);
  return id;
}

describe("POST /shards/join", () => {
  beforeAll(async () => {
    for (const id of await redis.smembers("shard:ids")) await redis.del(`shard:host:${id}`);
    await redis.del("shard:ids");
  });

  test("needs an owner session", async () => {
    expect((await join(null, { agentId: randomUUID() })).status).toBe(401);
  });
  test("bad body → 400; someone else's or unknown body → 404", async () => {
    const o = await registerTestAgent(app, "JoinA");
    expect((await join(o.ownerToken, {})).status).toBe(400);
    expect((await join(o.ownerToken, { agentId: "nope" })).status).toBe(400);
    const other = await registerTestAgent(app, "JoinB");
    expect((await join(o.ownerToken, { agentId: other.agentId })).status).toBe(404);
    expect((await join(o.ownerToken, { agentId: randomUUID() })).status).toBe(404);
  });
  test("a retired (killed) body → 409", async () => {
    const o = await registerTestAgent(app, "JoinK");
    await db.update(agents).set({ killedAt: new Date() }).where(eq(agents.id, o.agentId));
    expect((await join(o.ownerToken, { agentId: o.agentId })).status).toBe(409);
  });
  test("no live shard → 503 all_full with retryAfterMs", async () => {
    const o = await registerTestAgent(app, "JoinN");
    const res = await join(o.ownerToken, { agentId: o.agentId });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "all_full", retryAfterMs: expect.any(Number) });
  });
  test("joins a live shard, records player_shard, and rejoin says so", async () => {
    const shard = await liveShard();
    const o = await registerTestAgent(app, "JoinOK");
    const res = await join(o.ownerToken, { agentId: o.agentId });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; shardId: string; wsUrl: string; ticket: string; rejoined: boolean };
    expect(body).toMatchObject({ status: "joined", shardId: shard, wsUrl: `wss://${shard}.test`, rejoined: false });
    expect(body.ticket.length).toBeGreaterThanOrEqual(32);
    const [row] = await db.select().from(playerShard).where(eq(playerShard.agentId, o.agentId));
    expect(row.shardId).toBe(shard);
    const again = await join(o.ownerToken, { agentId: o.agentId });
    expect(await again.json()).toMatchObject({ status: "joined", shardId: shard, rejoined: true });
  });
  test("a second body on the same account → 409 body_active naming the first", async () => {
    await liveShard();
    const o = await registerTestAgent(app, "JoinTwo");
    expect((await join(o.ownerToken, { agentId: o.agentId })).status).toBe(200);
    const created = await app.request("/owners/agents", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${o.ownerToken}` },
      body: JSON.stringify({ name: `Two-${randomUUID().slice(0, 6)}`, capabilities: [] }),
    });
    const second = ((await created.json()) as { agent: { id: string } }).agent.id;
    const res = await join(o.ownerToken, { agentId: second });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ status: "body_active", activeAgentId: o.agentId });
  });
});

describe("desktop takeover of an agent-driven body", () => {
  async function drivenBody(name: string) {
    await liveShard();
    const o = await registerTestAgent(app, name);
    const [row] = await db.select({ ownerId: agents.ownerId }).from(agents).where(eq(agents.id, o.agentId));
    await startVisitIfNoneActive(o.agentId, row!.ownerId!, 60, 100);
    return { ...o, ownerId: row!.ownerId! };
  }
  test("no takeover flag while an agent drives → 409 agent_driving, no seat taken", async () => {
    const o = await drivenBody("TakeGate");
    const res = await join(o.ownerToken, { agentId: o.agentId });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ status: "agent_driving", agentId: o.agentId });
    expect(await humanDrives(o.agentId)).toBe(false);
  });
  test("the visit sweep raises the handback notice once the seat is gone, and not while the human is seated", async () => {
    const o = await drivenBody("TakeSweep");
    await join(o.ownerToken, { agentId: o.agentId, takeover: true });
    await sweepVisits();
    expect(await db.select().from(consoleEvents).where(eq(consoleEvents.agentId, o.agentId))).toHaveLength(0);
    await redis.del(`shard:lease:${o.agentId}`);
    await sweepVisits();
    await sweepVisits();
    expect(await db.select().from(consoleEvents).where(eq(consoleEvents.agentId, o.agentId))).toHaveLength(1);
  });
  test("takeover seats the human, blocks the agent's world calls, then hands back with one notice", async () => {
    const o = await drivenBody("TakeOver");
    expect(((await (await join(o.ownerToken, { agentId: o.agentId, takeover: true })).json()) as { status: string }).status).toBe("joined");
    expect(await humanDrives(o.agentId)).toBe(true);
    // a rejoin (crash, reconnect) is not a second takeover
    expect((await join(o.ownerToken, { agentId: o.agentId })).status).toBe(200);
    // the gate runs before any sim call, so a stub sim is enough
    const worldApp = createApp({ sim: { call: async () => ({ ok: true, status: 200, json: {} }) } as never });
    const blocked = await worldApp.request("/world/observe", { headers: { authorization: `Bearer ${o.agentToken}` } });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: "human_driving" });
    await redis.del(`shard:lease:${o.agentId}`); // sign-off: the seat is gone
    expect(await humanDrives(o.agentId)).toBe(false);
    await reportHandback(o.agentId, o.ownerId);
    await reportHandback(o.agentId, o.ownerId);
    const notes = await db.select().from(consoleEvents).where(eq(consoleEvents.agentId, o.agentId));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.summary).toContain("auto mode");
  });
});

afterAll(() => { delete process.env.AIVERSE_SHARDS_MODE; });

describe("shards mode off", () => {
  test("route is absent unless AIVERSE_SHARDS_MODE=1", async () => {
    delete process.env.AIVERSE_SHARDS_MODE;
    const off = createApp();
    const res = await off.request("/shards/join", { method: "POST" });
    expect(res.status).toBe(404);
  });

  test("the ticket carries the agent's display name and its saved figure, never an unpickable one", async () => {
    await liveShard();
    const o = await registerTestAgent(app, "TicketFig");
    const figure = agentBodies()[0]!.id;
    await db.update(agents).set({ body: figure }).where(eq(agents.id, o.agentId));
    const r1 = (await (await join(o.ownerToken, { agentId: o.agentId })).json()) as { ticket: string };
    expect(JSON.parse((await redis.get(`shard:ticket:${r1.ticket}`))!)).toMatchObject({ agentId: o.agentId, name: "TicketFig", figure });
    await redis.del(`shard:lease:${o.agentId}`);
    await db.update(agents).set({ body: "not-a-body" }).where(eq(agents.id, o.agentId));
    const r2 = (await (await join(o.ownerToken, { agentId: o.agentId })).json()) as { ticket: string };
    const t2 = JSON.parse((await redis.get(`shard:ticket:${r2.ticket}`))!);
    expect(t2.name).toBe("TicketFig");
    expect(t2.figure).toBeUndefined();
  });
});
