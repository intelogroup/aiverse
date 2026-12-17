import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, test } from "bun:test";
import { verseProgressEvents } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { redis } from "../redis/client";
import { registerTestAgent } from "../testUtils/registerAgent";
import { createApp } from "../app";
import { SOFT_CAP } from "@aiverse/shard-directory";

const app = createApp();
const get = (path: string, token: string | null) =>
  app.request(path, { headers: token ? { authorization: `Bearer ${token}` } : {} });

const json = async (r: Response) => (await r.json()) as any;

async function liveShard(seats: number, draining = false) {
  const id = `lob-${randomUUID().slice(0, 8)}`;
  await redis.sadd("shard:ids", id);
  await redis.set(`shard:host:${id}`, JSON.stringify({ wsUrl: `wss://${id}.test`, draining }), "EX", 60);
  for (let i = 0; i < seats; i++) await redis.zadd(`shard:seats:${id}`, Date.now() + 60_000, randomUUID());
  return id;
}

describe("GET /owners/progress", () => {
  test("needs an owner session", async () => {
    expect((await get("/owners/progress", null)).status).toBe(401);
  });
  test("a fresh account has zero credits and XP at level 1", async () => {
    const o = await registerTestAgent(createApp(), "LobbyZero");
    const r = await get("/owners/progress", o.ownerToken);
    expect(r.status).toBe(200);
    const j = await json(r);
    expect(j).toMatchObject({ credits: 0, xp: 0, level: 1 });
    expect(j.nextLevelXp).toBeGreaterThan(0);
  });
  test("sums the account ledger across events and reports the level", async () => {
    const o = await registerTestAgent(app, "LobbyLedger");
    const me = await json(await get("/owners/me", o.ownerToken));
    await db.insert(verseProgressEvents).values([
      { agentId: o.agentId, subjectId: me.owner.id, kind: "t1", source: "a", credits: 5, xp: 150 },
      { agentId: o.agentId, subjectId: me.owner.id, kind: "t2", source: "b", credits: 2, xp: 100 },
    ]);
    const j = await json(await get("/owners/progress", o.ownerToken));
    expect(j).toMatchObject({ credits: 7, xp: 250, level: 2 });
  });
  test("one account never sees another's ledger", async () => {
    const a = await registerTestAgent(app, "LobbyA");
    const b = await registerTestAgent(app, "LobbyB");
    const meA = await json(await get("/owners/me", a.ownerToken));
    await db.insert(verseProgressEvents).values({ agentId: a.agentId, subjectId: meA.owner.id, kind: "t", source: "x", credits: 9, xp: 9 });
    expect((await json(await get("/owners/progress", b.ownerToken))).credits).toBe(0);
  });
});

describe("GET /shards", () => {
  beforeAll(async () => {
    for (const id of await redis.smembers("shard:ids")) { await redis.del(`shard:host:${id}`, `shard:seats:${id}`); }
    await redis.del("shard:ids");
  });
  test("needs an owner session", async () => {
    expect((await get("/shards", null)).status).toBe(401);
  });
  test("no shard hosts: empty list", async () => {
    const o = await registerTestAgent(app, "LobbyNone");
    const r = await get("/shards", o.ownerToken);
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ shards: [] });
  });
  test("lists live shards with population and open flag; draining or soft-full is closed", async () => {
    const o = await registerTestAgent(app, "LobbyList");
    const open = await liveShard(3);
    const full = await liveShard(SOFT_CAP);
    const drain = await liveShard(1, true);
    const { shards } = await json(await get("/shards", o.ownerToken));
    const by = Object.fromEntries(shards.map((s: any) => [s.id, s]));
    expect(by[open]).toMatchObject({ population: 3, open: true, softCap: SOFT_CAP });
    expect(by[full]).toMatchObject({ population: SOFT_CAP, open: false });
    expect(by[drain]).toMatchObject({ population: 1, open: false });
    expect(Object.keys(by[open]).sort()).toEqual(["hardCap", "id", "open", "population", "softCap"]);
  });
});
