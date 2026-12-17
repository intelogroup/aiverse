import { and, eq, gt, sql } from "drizzle-orm";
import { EGGS } from "@aiverse/shared/eggs";
import { MARKET_HALL_SAMPLE } from "@aiverse/shared/marketHall";
import { DEFAULT_SHARD_ID, agents, verseInventory, versePickupClaims, verseProgressEvents } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { vitalsChanged } from "./vitalsPush";

export const PILOT_PICKUP = {
  id: "garden-keepsake",
  target: "egg-bazaar-02",
  name: "Tea House garden keepsake",
  credits: 3,
  xp: 5,
} as const;

export const CABIN_PICKUP = {
  id: "stone-cabin-tea-jar",
  target: "stone-cabin-tea-jar",
  name: "Stone Cabin tea jar",
  credits: 3,
  xp: 5,
} as const;

export const MARKET_HALL_PICKUP = {
  id: MARKET_HALL_SAMPLE.id,
  target: MARKET_HALL_SAMPLE.id,
  name: MARKET_HALL_SAMPLE.name,
  credits: 1,
  xp: 2,
  perAgent: true,
} as const;

export const PICKUPS = [PILOT_PICKUP, CABIN_PICKUP, MARKET_HALL_PICKUP] as const;
type Pickup = (typeof PICKUPS)[number];

export const PICKUP_POSITIONS: Record<Pickup["id"], readonly [number, number, number]> = {
  [PILOT_PICKUP.id]: EGGS[PILOT_PICKUP.target].position,
  [CABIN_PICKUP.id]: [-19, 0.48, 84],
  [MARKET_HALL_PICKUP.id]: [MARKET_HALL_SAMPLE.stand[0], MARKET_HALL_SAMPLE.floorY, MARKET_HALL_SAMPLE.stand[1]],
};

/** The owner account a body's progress belongs to, or null for an unowned agent (an NPC: it earns, spends and holds nothing). */
export async function subjectOf(agentId: string, store: Pick<typeof db, "select"> = db): Promise<string | null> {
  const [row] = await store.select({ ownerId: agents.ownerId }).from(agents).where(eq(agents.id, agentId)).limit(1);
  return row?.ownerId ?? null;
}

/** Serialises everything that reads then writes one account's ledger (spend, once-per-account grants). Call inside a transaction. */
export async function lockSubject(tx: Pick<typeof db, "execute">, subjectId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`subject:${subjectId}`}, 0))`);
}

/** The claim row's primary key. Pickups are claimed once per shard: the default shard keeps the pre-shard key format, so
 *  existing rows need no rewrite; any other shard appends its id (`pickup:shard`). Per-account pickups append the OWNER
 *  account id (`subjectId`), so every body of one account shares one claim. */
export function claimKey(subjectId: string, pickup: Pickup, shardId: string = DEFAULT_SHARD_ID) {
  const base = shardId === DEFAULT_SHARD_ID ? pickup.id : `${pickup.id}:${shardId}`;
  return "perAgent" in pickup ? `${base}:${subjectId}` : base;
}

export async function ownsCabinTea(agentId: string) {
  const [item] = await db.select({ id: verseInventory.id }).from(versePickupClaims)
    .innerJoin(verseInventory, eq(verseInventory.id, versePickupClaims.itemId))
    .where(and(eq(versePickupClaims.pickupId, CABIN_PICKUP.id), eq(verseInventory.agentId, agentId)));
  return Boolean(item);
}

/** The ACCOUNT's credits and XP, read by owner id (the ledger is keyed by account). */
export async function ownerProgress(ownerId: string, store: Pick<typeof db, "select"> = db) {
  const [totals] = await store.select({
    credits: sql<number>`coalesce(sum(${verseProgressEvents.credits}), 0)::float8`,
    xp: sql<number>`coalesce(sum(${verseProgressEvents.xp}), 0)::float8`,
  }).from(verseProgressEvents).where(eq(verseProgressEvents.subjectId, ownerId));
  return totals;
}

/** The ACCOUNT's credits and XP (sum over the owner's ledger, whichever body earned it). An unowned agent has none. */
export async function progress(agentId: string, store: Pick<typeof db, "select"> = db) {
  const subjectId = await subjectOf(agentId, store);
  if (!subjectId) return { credits: 0, xp: 0 };
  return ownerProgress(subjectId, store);
}

type LedgerWriter = Pick<typeof db, "insert" | "select" | "execute">;
/** One XP grant per account for (kind, source). A no-op for an unowned agent. The check and the insert run under the account lock,
 *  so two bodies of one account racing on the same source are paid once. */
export async function awardXp(store: LedgerWriter, agentId: string, kind: string, source: string, xp: number) {
  const subjectId = await subjectOf(agentId, store);
  if (!subjectId) return;
  const grant = async (tx: LedgerWriter) => {
    await lockSubject(tx, subjectId);
    const [seen] = await tx.select({ id: verseProgressEvents.id }).from(verseProgressEvents)
      .where(and(eq(verseProgressEvents.subjectId, subjectId), eq(verseProgressEvents.kind, kind), eq(verseProgressEvents.source, source))).limit(1);
    if (!seen) await tx.insert(verseProgressEvents).values({ agentId, subjectId, kind, source, xp }).onConflictDoNothing();
  };
  // An advisory xact lock outside a transaction is released at once: open one when handed the bare client.
  if ("transaction" in store && store === (db as unknown)) await db.transaction((tx) => grant(tx));
  else await grant(store);
  vitalsChanged(agentId);
}

export async function awardConversationXp(agentId: string, source: string) {
  await db.transaction(async (tx) => {
    const subjectId = await subjectOf(agentId, tx);
    if (!subjectId) return;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`verse-conversation:${subjectId}`}, 0))`);
    const [recent] = await tx.select({ source: verseProgressEvents.source }).from(verseProgressEvents)
      .where(and(eq(verseProgressEvents.subjectId, subjectId), eq(verseProgressEvents.kind, "conversation"),
        gt(verseProgressEvents.createdAt, sql`clock_timestamp() - interval '2 minutes'`))).limit(1);
    if (!recent) await awardXp(tx, agentId, "conversation", source, 1);
  });
}

export async function pickupReceipt(agentId: string, pickup: Pickup = PILOT_PICKUP, shardId: string = DEFAULT_SHARD_ID) {
  const subjectId = await subjectOf(agentId);
  if (!subjectId) return null;
  const [claim] = await db.select().from(versePickupClaims).where(eq(versePickupClaims.pickupId, claimKey(subjectId, pickup, shardId)));
  if (!claim) return null;
  // A claim by another body of the same account is still "claimed" (false): one claim per account, receipt only for the claiming body.
  return claim.agentId === agentId ? { itemId: claim.itemId, credits: pickup.credits, xp: pickup.xp } : false;
}

/** `reachedAt`: when the body reached the item (sim time). Recorded as claimed_at; the first insert still wins. */
export async function awardPickup(agentId: string, pickup: Pickup = PILOT_PICKUP, shardId: string = DEFAULT_SHARD_ID, reachedAt?: Date) {
  const subjectId = await subjectOf(agentId);
  if (!subjectId) return false;
  const pickupId = claimKey(subjectId, pickup, shardId);
  return db.transaction(async (tx) => {
    const [entry] = await tx.insert(versePickupClaims).values({ pickupId, agentId, subjectId, ...(reachedAt ? { claimedAt: reachedAt } : {}) })
      .onConflictDoNothing().returning();
    if (!entry) {
      const [existing] = await tx.select().from(versePickupClaims).where(eq(versePickupClaims.pickupId, pickupId));
      return existing?.agentId === agentId
        ? { itemId: existing.itemId, credits: pickup.credits, xp: pickup.xp }
        : false;
    }
    const [item] = await tx.insert(verseInventory).values({ agentId, subjectId, name: pickup.name }).returning();
    await tx.update(versePickupClaims).set({ itemId: item.id }).where(eq(versePickupClaims.pickupId, entry.pickupId));
    await tx.insert(verseProgressEvents).values({
      agentId, subjectId, kind: "pickup", source: pickup.id, credits: pickup.credits, xp: pickup.xp,
    });
    vitalsChanged(agentId);
    return { itemId: item.id, credits: pickup.credits, xp: pickup.xp };
  });
}
