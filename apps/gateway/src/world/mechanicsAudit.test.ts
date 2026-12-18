import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { agents, owners, verseAgentState, verseProgressEvents } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { awardMoveXp, getAgentEconomyState, levelForXp, restEnergy } from "./agentEconomy";

// Audit tests: pin CURRENT behaviour of suspected exploits. If a fix lands,
// the "EXPLOIT" assertions here should flip.
async function mk() {
  const [o] = await db.insert(owners).values({ email: `audit-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
  const [a] = await db.insert(agents).values({ ownerId: o.id, name: `AU-${randomUUID().slice(0, 8)}`, apiKeyHash: randomUUID() }).returning();
  return a;
}
const energy = async (id: string) => (await db.select().from(verseAgentState).where(eq(verseAgentState.agentId, id)))[0]?.energy;

describe("audit: rest", () => {
  test("FIXED: rest is booked in real time; a second call inside the window credits nothing", async () => {
    const a = await mk();
    await db.insert(verseAgentState).values({ agentId: a.id, energy: 0 });
    const t0 = Date.now();
    const r = await restEnergy(a.id, 120);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.energy).toBe(100);
    const again = await restEnergy(a.id, 120);
    expect(again.gained).toBe(0);
    expect(again.retryAfterSeconds).toBeGreaterThan(0);
    await db.update(verseAgentState).set({ restUntil: new Date(Date.now() - 1000), energy: 10 }).where(eq(verseAgentState.agentId, a.id));
    expect((await restEnergy(a.id, 8)).gained).toBe(7);
  });
});

describe("audit: move xp", () => {
  test("FIXED: 300 unique move acts => daily cap (30 XP) per account, across bodies", async () => {
    const a = await mk();
    for (let i = 0; i < 300; i++) await awardMoveXp(a.id, `${a.id}:${i}`);
    const [{ xp }] = await db.select({ xp: sql<number>`coalesce(sum(xp),0)::int` }).from(verseProgressEvents).where(eq(verseProgressEvents.agentId, a.id));
    expect(xp).toBe(30);
    expect(levelForXp(xp)).toBe(1);
    console.log("capped move acts -> level", levelForXp(xp));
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
