import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { DEFAULT_SHARD_ID, agentEvents, agents, owners, versePickupClaims, verseProgressEvents, verseStallStock } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { batchedDelete } from "../jobs/gc";
import { buyFromStall, listStalls, STALL_SEED } from "./agentStalls";
import { awardPickup, claimKey, PICKUPS, PILOT_PICKUP } from "./verseProgress";

// Shard-ready schema (migration 0062): pickups are claimed once per shard, stall stock is per shard, the default shard keeps the
// pre-shard key format, claim time is recorded, and agent_events is retention-deletable. Real DB (aiverse_test).

async function agent() {
  const [owner] = await db.insert(owners).values({ email: `shard-${randomUUID()}@example.com`, passwordHash: "unused-in-test" }).returning();
  const [a] = await db.insert(agents).values({ ownerId: owner.id, name: `S-${randomUUID().slice(0, 8)}`, apiKeyHash: randomUUID() }).returning();
  return a;
}
const BAKERY = STALL_SEED[0];
const shard = () => `t-${randomUUID().slice(0, 8)}`;

describe("claimKey", () => {
  test("default shard keeps the pre-shard format", () => {
    expect(claimKey("A", PILOT_PICKUP)).toBe(PILOT_PICKUP.id);
    expect(claimKey("A", PILOT_PICKUP, DEFAULT_SHARD_ID)).toBe(PILOT_PICKUP.id);
  });
  test("other shards append their id; per-agent pickups append the agent after the shard", () => {
    expect(claimKey("A", PILOT_PICKUP, "s2")).toBe(`${PILOT_PICKUP.id}:s2`);
    const perAgent = PICKUPS.find((p) => "perAgent" in p);
    if (perAgent) {
      expect(claimKey("A", perAgent)).toBe(`${perAgent.id}:A`);
      expect(claimKey("A", perAgent, "s2")).toBe(`${perAgent.id}:s2:A`);
    }
  });
});

describe("pickups per shard", () => {
  test("one-of-a-kind pickup is claimable once in each shard, and only once within a shard", async () => {
    const [a, b] = [await agent(), await agent()];
    const [s1, s2] = [shard(), shard()];
    const first = await awardPickup(a.id, PILOT_PICKUP, s1);
    expect(first).toMatchObject({ itemId: expect.any(String) });
    expect(await awardPickup(b.id, PILOT_PICKUP, s1)).toBe(false); // lost the race in s1
    expect(await awardPickup(b.id, PILOT_PICKUP, s2)).toMatchObject({ itemId: expect.any(String) }); // free in s2
    expect(await awardPickup(a.id, PILOT_PICKUP, s1)).toMatchObject({ itemId: (first as { itemId: string }).itemId }); // idempotent
  });

  test("records the reach time passed in, else the insert time", async () => {
    const [a, b] = [await agent(), await agent()];
    const reached = new Date(Date.now() - 60_000);
    const s = shard();
    await awardPickup(a.id, PILOT_PICKUP, s, reached);
    const [row] = await db.select().from(versePickupClaims).where(eq(versePickupClaims.pickupId, claimKey(a.id, PILOT_PICKUP, s)));
    expect(row.claimedAt.getTime()).toBe(reached.getTime());
    const s2 = shard();
    await awardPickup(b.id, PILOT_PICKUP, s2);
    const [row2] = await db.select().from(versePickupClaims).where(eq(versePickupClaims.pickupId, claimKey(b.id, PILOT_PICKUP, s2)));
    expect(Math.abs(row2.claimedAt.getTime() - Date.now())).toBeLessThan(60_000);
  });
});

describe("stall stock per shard", () => {
  test("a purchase in one shard leaves another shard's stock untouched, and an unseen shard is seeded lazily", async () => {
    const [s1, s2] = [shard(), shard()];
    const buyer = await agent();
    await db.insert(verseProgressEvents).values({ agentId: buyer.id, kind: "grant", source: `g-${randomUUID()}`, credits: 1000 });
    const item = BAKERY.items[0];
    const before = (await listStalls(db, s2)).find((s) => s.id === BAKERY.id)!.items.find((i) => i.name === item.name)!;
    await listStalls(db, s1);
    const r = await buyFromStall(buyer.id, BAKERY.id, item.name, s1);
    expect(r.ok).toBe(true);
    const after1 = (await listStalls(db, s1)).find((s) => s.id === BAKERY.id)!.items.find((i) => i.name === item.name)!;
    const after2 = (await listStalls(db, s2)).find((s) => s.id === BAKERY.id)!.items.find((i) => i.name === item.name)!;
    expect(after1.stock).toBe(item.stock - 1);
    expect(after2.stock).toBe(before.stock);
    const rows = await db.select().from(verseStallStock).where(and(eq(verseStallStock.stallId, BAKERY.id), eq(verseStallStock.itemName, item.name)));
    expect(new Set(rows.map((x) => x.shardId)).has(s1) && new Set(rows.map((x) => x.shardId)).has(s2)).toBe(true);
  });
});

describe("agent_events retention", () => {
  test("batchedDelete removes events older than the window and keeps fresh ones", async () => {
    const a = await agent();
    const old = new Date(Date.now() - 100 * 86_400_000);
    await db.insert(agentEvents).values([{ agentId: a.id, type: "t", createdAt: old }, { agentId: a.id, type: "t" }]);
    expect(await batchedDelete("agent_events", "90 days")).toBeGreaterThanOrEqual(1);
    const left = await db.select().from(agentEvents).where(eq(agentEvents.agentId, a.id));
    expect(left).toHaveLength(1);
  });
});
