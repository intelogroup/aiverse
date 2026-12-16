import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { agents, owners, versePickupClaims, verseProgressEvents } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { deleteAccountCascade, deleteAgentCascade } from "../util/deleteAgent";
import { buyFromStall, STALL_SEED } from "./agentStalls";
import { claimStipends, creditStallConsumption } from "./agentEconomy";
import { awardPickup, awardXp, progress, PICKUPS } from "./verseProgress";

// Account-level progress (migration 0063): XP, credits and pickups belong to the owner account, bodies are interchangeable,
// NPCs (unowned agents) hold nothing. Real DB (aiverse_test).

async function owner() {
  const [o] = await db.insert(owners).values({ email: `acct-${randomUUID()}@example.com`, passwordHash: "unused-in-test" }).returning();
  return o;
}
async function body(ownerId: string | null) {
  const [a] = await db.insert(agents).values({ ownerId, name: `B-${randomUUID().slice(0, 8)}`, apiKeyHash: randomUUID() }).returning();
  return a;
}
const PER_AGENT = PICKUPS.find((p) => "perAgent" in p)!;

describe("account-level progress", () => {
  test("two bodies of one owner share XP and credits", async () => {
    const o = await owner();
    const [a, b] = [await body(o.id), await body(o.id)];
    await awardXp(db, a.id, "move", `t:${randomUUID()}`, 3);
    await awardXp(db, b.id, "move", `t:${randomUUID()}`, 4);
    expect((await progress(a.id)).xp).toBe(7);
    expect((await progress(b.id)).xp).toBe(7);
  });

  test("another owner's progress is not shared", async () => {
    const [a, c] = [await body((await owner()).id), await body((await owner()).id)];
    await awardXp(db, a.id, "move", `t:${randomUUID()}`, 5);
    expect((await progress(c.id)).xp).toBe(0);
  });

  test("first-login stipend is once per account, not once per body", async () => {
    const o = await owner();
    const [a, b] = [await body(o.id), await body(o.id)];
    expect((await claimStipends(a.id)).granted).toBe("first_login");
    expect((await claimStipends(b.id)).granted).toBeNull();
  });

  test("a per-agent pickup is claimable once per account", async () => {
    const o = await owner();
    const [a, b] = [await body(o.id), await body(o.id)];
    expect(await awardPickup(a.id, PER_AGENT)).toBeTruthy();
    expect(await awardPickup(b.id, PER_AGENT)).toBe(false);
  });

  test("deleting a body keeps the account's XP and its pickup claim", async () => {
    const o = await owner();
    const [a, b] = [await body(o.id), await body(o.id)];
    await awardXp(db, a.id, "move", `t:${randomUUID()}`, 9);
    await awardPickup(a.id, PER_AGENT);
    await db.transaction((tx) => deleteAgentCascade(tx, a.id));
    expect((await progress(b.id)).xp).toBeGreaterThanOrEqual(9);
    expect(await awardPickup(b.id, PER_AGENT)).toBe(false);
  });

  test("two bodies spending one balance concurrently cannot overdraw", async () => {
    const o = await owner();
    const [a, b] = [await body(o.id), await body(o.id)];
    const bread = STALL_SEED[0].items.find((i) => i.name === "Fresh bread loaf")!;
    await db.insert(verseProgressEvents).values({ agentId: a.id, kind: "stipend", source: `grant:${randomUUID()}`, credits: bread.price });
    const results = await Promise.all([a, b].map((x) => buyFromStall(x.id, STALL_SEED[0].id, bread.name)));
    expect(results.filter((r) => r.ok).length).toBe(1);
    expect((await progress(a.id)).credits).toBe(0);
  });

  test("deleting an account deletes its bodies and its progress", async () => {
    const o = await owner();
    const a = await body(o.id);
    await awardXp(db, a.id, "move", `t:${randomUUID()}`, 2);
    await db.transaction((tx) => deleteAccountCascade(tx, o.id));
    expect(await db.select().from(agents).where(eq(agents.id, a.id))).toHaveLength(0);
    expect(await db.select().from(verseProgressEvents).where(eq(verseProgressEvents.subjectId, o.id))).toHaveLength(0);
  });
});

describe("NPCs (unowned agents) hold nothing", () => {
  test("awards and stipends are no-ops and the balance stays zero", async () => {
    const npc = await body(null);
    await awardXp(db, npc.id, "move", `t:${randomUUID()}`, 5);
    expect((await claimStipends(npc.id)).granted).toBeNull();
    expect(await awardPickup(npc.id, PER_AGENT)).toBe(false);
    expect(await progress(npc.id)).toEqual({ credits: 0, xp: 0 });
    expect(await db.select().from(versePickupClaims).where(eq(versePickupClaims.agentId, npc.id))).toHaveLength(0);
  });

  test("food still restores energy exactly once (the receipt is per body)", async () => {
    const npc = await body(null);
    const visit = randomUUID();
    await creditStallConsumption(npc.id, visit, "act-1");
    await creditStallConsumption(npc.id, visit, "act-1");
    const rows = await db.select().from(verseProgressEvents)
      .where(and(eq(verseProgressEvents.agentId, npc.id), eq(verseProgressEvents.kind, "stall-consumption")));
    expect(rows).toHaveLength(1);
  });

  test("two bodies of one account racing on the same XP source are paid once", async () => {
    const o = await owner();
    const [a, b] = [await body(o.id), await body(o.id)];
    const source = `race:${randomUUID()}`;
    await Promise.all([awardXp(db, a.id, "discovery", source, 2), awardXp(db, b.id, "discovery", source, 2)]);
    expect((await progress(a.id)).xp).toBe(2);
  });
});
