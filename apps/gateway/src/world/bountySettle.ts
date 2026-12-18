import { randomInt } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { agents, verseBounties, verseBountyClaims, verseInventory } from "@aiverse/shared/schema";
import { db } from "../db/client";

export async function settleBounty(id: string) {
  const result = await db.transaction(async (tx) => {
    const [bounty] = await tx.select().from(verseBounties).where(eq(verseBounties.id, id)).for("update");
    if (!bounty) return { error: "bounty_not_found" } as const;
    if (bounty.settledAt) return { bounty };
    const [open] = await tx.select({ id: verseBounties.id }).from(verseBounties)
      .where(and(eq(verseBounties.id, id), gt(verseBounties.closesAt, sql`clock_timestamp()`)));
    if (open) return { error: "bounty_open" } as const;
    const claims = await tx.select({ agentId: verseBountyClaims.agentId, ownerId: agents.ownerId }).from(verseBountyClaims)
      .innerJoin(agents, eq(agents.id, verseBountyClaims.agentId))
      .where(eq(verseBountyClaims.bountyId, id)).for("key share", { of: agents });
    // One entry per account (many bodies must not multiply odds) and unowned
    // bodies cannot win: draw an account, then one of its entered bodies.
    const byOwner = new Map<string, string[]>();
    for (const e of claims) if (e.ownerId) byOwner.set(e.ownerId, [...(byOwner.get(e.ownerId) ?? []), e.agentId]);
    const accounts = [...byOwner.values()];
    const bodies = accounts.length ? accounts[randomInt(accounts.length)]! : [];
    const winner = bodies.length ? { agentId: bodies[randomInt(bodies.length)]! } : undefined;
    const [reward] = winner
      ? await tx.insert(verseInventory).values({ agentId: winner.agentId, name: bounty.rewardName }).returning()
      : [];
    const [settled] = await tx.update(verseBounties).set({
      settledAt: sql`clock_timestamp()`, winnerAgentId: winner?.agentId ?? null, rewardItemId: reward?.id ?? null,
    }).where(eq(verseBounties.id, id)).returning();
    return { bounty: settled };
  });
  return result;
}

