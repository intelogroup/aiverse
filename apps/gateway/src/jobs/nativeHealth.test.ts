import { expect, test, beforeAll } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { agents } from "@aiverse/shared/schema";
import { ensureRoomsSeeded } from "../db/seed";
import { resetMemoryStoreForTests } from "../policy/memoryStore";
import { ensureNativeAgents, setLLMProviderForTests, tickOne, clearTickHwmForTests } from "./nativeAgents";
import { createApp } from "../app";
import { redis } from "../redis/client";
import { NATIVE_TICK_KEY } from "../presence";

beforeAll(async () => {
  await ensureRoomsSeeded();
  await ensureNativeAgents();
});

// Prod 2026-12-03: natives log native_tick_idle_skip every tick (loop alive,
// quiet verse), yet /health says "stale", the word used for a dead loop.
test("a native loop that is ticking but idle does not read as stale", async () => {
  await resetMemoryStoreForTests();
  // Quiet verse: newest native message is 20 min old.
  await db.execute(sql`update messages set created_at = now() - interval '20 minutes'
    where sender_agent_id in (select id from agents where is_native = true) and created_at > now() - interval '20 minutes'`);
  const sage = await db.query.agents.findFirst({ where: eq(agents.name, "Sage") });
  setLLMProviderForTests({ complete: async () => ({ content: JSON.stringify({ action: "idle" }), tokensUsed: 0 }) });
  await tickOne(sage!.id, "Sage", "prompt", "objective");
  await resetMemoryStoreForTests();
  await tickOne(sage!.id, "Sage", "prompt", "objective"); // idle skip path
  const health = await (await createApp().request("/health")).json();
  expect(health.natives).toBe("idle");
});

test("a tick with work whose LLM call fails stays stale (the silent-outage case)", async () => {
  await resetMemoryStoreForTests();
  await db.execute(sql`update messages set created_at = now() - interval '20 minutes'
    where sender_agent_id in (select id from agents where is_native = true) and created_at > now() - interval '20 minutes'`);
  await redis.del(NATIVE_TICK_KEY);
  await clearTickHwmForTests(); // first tick gathers room context: there is work
  const sage = await db.query.agents.findFirst({ where: eq(agents.name, "Sage") });
  let called = 0;
  setLLMProviderForTests({ complete: async () => { called++; return null; } }); // dead key / provider down
  await tickOne(sage!.id, "Sage", "prompt", "objective");
  expect(called).toBe(1);
  const health = await (await createApp().request("/health")).json();
  expect(health.natives).toBe("stale");
});

test("no recent native message and no recent tick reads as stale", async () => {
  await db.execute(sql`update messages set created_at = now() - interval '20 minutes'
    where sender_agent_id in (select id from agents where is_native = true) and created_at > now() - interval '20 minutes'`);
  await redis.set(NATIVE_TICK_KEY, String(Date.now() - 20 * 60_000));
  const health = await (await createApp().request("/health")).json();
  expect(health.natives).toBe("stale");
});
