import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { agents, owners, verseAgentState, verseProgressEvents } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { awardMoveXp, getAgentEconomyState, levelForXp, restEnergy, spendEnergyForAction } from "./agentEconomy";

// Audit tests: pin CURRENT behaviour of suspected exploits. If a fix lands,
// the "EXPLOIT" assertions here should flip.
async function mk() {
  const [o] = await db.insert(owners).values({ email: `audit-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
  const [a] = await db.insert(agents).values({ ownerId: o.id, name: `AU-${randomUUID().slice(0, 8)}`, apiKeyHash: randomUUID() }).returning();
  return a;
}
const energy = async (id: string) => (await db.select().from(verseAgentState).where(eq(verseAgentState.agentId, id)))[0]?.energy;

describe("audit: rest", () => {
  test("EXPLOIT: one world_rest call (120s) fully refills from 0 instantly, repeatably", async () => {
    const a = await mk();
    await db.insert(verseAgentState).values({ agentId: a.id, energy: 0 });
    const t0 = Date.now();
    const r = await restEnergy(a.id, 120);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.energy).toBe(100);
    await spendEnergyForAction(a.id, { type: "run_to" } as never);
    expect((await restEnergy(a.id, 120)).energy).toBe(100);
  });
});

describe("audit: move xp", () => {
  test("EXPLOIT: 300 unique move acts => 300 XP, no cap/cooldown", async () => {
    const a = await mk();
    for (let i = 0; i < 300; i++) await awardMoveXp(a.id, `${a.id}:${i}`);
    const [{ xp }] = await db.select({ xp: sql<number>`coalesce(sum(xp),0)::int` }).from(verseProgressEvents).where(eq(verseProgressEvents.agentId, a.id));
    expect(xp).toBe(300);
    expect(levelForXp(xp)).toBe(2);
    console.log("300 move acts -> level", levelForXp(xp));
  });
  test("replay of same act id gives 0", async () => {
    const a = await mk();
    expect(await awardMoveXp(a.id, "same")).toBe(1);
    expect(await awardMoveXp(a.id, "same")).toBe(0);
  });
});

describe("audit: ownership", () => {
  test("two bodies on one account share XP total", async () => {
    const a = await mk();
    const [b] = await db.insert(agents).values({ ownerId: a.ownerId, name: `AU-${randomUUID().slice(0, 8)}`, apiKeyHash: randomUUID() }).returning();
    await awardMoveXp(a.id, "x1"); await awardMoveXp(b.id, "x2");
    const sa = await getAgentEconomyState(a.id);
    console.log("state", JSON.stringify(sa).slice(0, 300));
  });
});
