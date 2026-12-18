import { randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { agents, owners, verseBounties, verseBountyClaims } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { sweepBounties } from "./verseBounties";

async function account(bodies: number) {
  const [o] = await db.insert(owners).values({ email: `bounty-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
  const rows = await db.insert(agents).values(Array.from({ length: bodies }, () => ({
    ownerId: o.id, name: `B-${randomUUID().slice(0, 8)}`, apiKeyHash: randomUUID(),
  }))).returning();
  return rows.map((r) => r.id);
}

test("sweep settles closed bounties; odds are per account, not per body", async () => {
  const [many, one] = [await account(20), await account(1)];
  const rows = await db.insert(verseBounties).values(Array.from({ length: 60 }, () => ({
    title: "odds", rewardName: "Token", closesAt: new Date(Date.now() - 1000),
  }))).returning();
  await db.insert(verseBountyClaims).values(rows.flatMap((b) => [...many, ...one].map((agentId) => ({ bountyId: b.id, agentId }))));
  expect(await sweepBounties()).toBeGreaterThanOrEqual(60);
  expect(await sweepBounties()).toBe(0); // idempotent: nothing left to settle
  const settled = await db.select().from(verseBounties).where(inArray(verseBounties.id, rows.map((r) => r.id)));
  const oneWins = settled.filter((b) => b.winnerAgentId === one[0]).length;
  expect(settled.every((b) => b.settledAt && b.rewardItemId)).toBe(true);
  // per-body odds would give ~3 of 60; per-account ~30.
  expect(oneWins).toBeGreaterThan(12);
});
