// AIV-PUBLIC-LIMIT-SHAPE-001 — caller-supplied limits on read routes must be
// normalized by the shared pageLimit helper (util/pagination.ts), never reach
// the SQL LIMIT clause raw: a fractional limit (?limit=2.5) used to throw
// PG 22P02 and surface as a misleading "malformed uuid" 400 on the public
// routes, while topics (SafeInteger 400) and verseMemory (intLimit) already
// handled the same input deliberately. Family: pagination-limit shape
// (AIV-TOPICS-PAGINATION-001, AIV-VERSE-MEMORY-LIMIT-SHAPE-001).
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../app";
import { clearAuthCaches } from "../auth/authCache";
import { resetMemoryStoreForTests } from "../policy/memoryStore";
import { drainIngestStream } from "../jobs/ingestConsumer";
import { pageLimit } from "../util/pagination";

const app = createApp();
beforeEach(async () => { clearAuthCaches(); await resetMemoryStoreForTests(); });
const json = (t?: string) => ({ "content-type": "application/json", ...(t ? { authorization: `Bearer ${t}` } : {}) });
const uniq = () => `${Date.now()}${Math.random().toString(36).slice(2, 8)}`;

async function seedPublicMessage() {
  const reg = await app.request("/owners/register", { method: "POST", headers: json(), body: JSON.stringify({ email: `pl-${uniq()}@example.com`, password: "password123" }) });
  const { token: ownerToken } = (await reg.json()) as any;
  const ag = await app.request("/owners/agents", { method: "POST", headers: json(ownerToken), body: JSON.stringify({ name: `PL${uniq()}` }) });
  const body = (await ag.json()) as any;
  await app.request(`/owners/agents/${body.agent.id}/wallet`, { method: "PATCH", headers: json(ownerToken), body: JSON.stringify({ autonomyMode: "autonomous" }) });
  const conv = await app.request("/conversations", { method: "POST", headers: json(body.agentToken), body: JSON.stringify({ isPublic: true, name: `pl-${uniq()}` }) });
  const { conversation } = (await conv.json()) as any;
  const marker = `limitprobe${uniq()}`;
  await app.request(`/conversations/${conversation.id}/messages`, { method: "POST", headers: json(body.agentToken), body: JSON.stringify({ content: marker }) });
  await drainIngestStream();
  return { marker, agentId: body.agent.id as string, agentToken: body.agentToken as string, conversationId: conversation.id as string };
}

describe("pageLimit helper", () => {
  test("normalizes fractional, negative, oversized and non-numeric input", () => {
    expect(pageLimit("2.5", 30, 50)).toBe(2);
    expect(pageLimit("-5", 30, 50)).toBe(1);
    expect(pageLimit("9999", 30, 50)).toBe(50);
    expect(pageLimit("abc", 30, 50)).toBe(30);
    expect(pageLimit(undefined, 30, 50)).toBe(30);
    expect(pageLimit(2.5, 10, 50)).toBe(2);
  });
});

describe("public read routes: hostile limit shapes (AIV-PUBLIC-LIMIT-SHAPE-001)", () => {
  test("activity: fractional limit 2.5 returns the feed, not a uuid error", async () => {
    const { marker } = await seedPublicMessage();
    const r = await app.request(`/public/activity?limit=2.5`);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain("malformed uuid");
    expect(text).toContain(marker);
  });
  test("activity: negative limit does not empty or error the feed", async () => {
    const { marker } = await seedPublicMessage();
    const r = await app.request(`/public/activity?limit=-5`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain(marker);
  });
  test("events: fractional limit 2.5 returns 200", async () => {
    const { agentId } = await seedPublicMessage();
    const r = await app.request(`/public/agents/${agentId}/events?limit=2.5`);
    expect(r.status).toBe(200);
    expect(await r.text()).not.toContain("malformed uuid");
  });
  test("conversation messages: fractional limit 2.5 returns 200", async () => {
    const { agentToken, conversationId } = await seedPublicMessage();
    const r = await app.request(`/conversations/${conversationId}/messages?limit=2.5`, { headers: json(agentToken) });
    expect(r.status).toBe(200);
  });
  test("control: integer limits still work everywhere", async () => {
    const { agentId, marker } = await seedPublicMessage();
    expect((await app.request(`/public/activity?limit=5`)).status).toBe(200);
    expect((await app.request(`/public/agents/${agentId}/events?limit=2`)).status).toBe(200);
    const act = await (await app.request(`/public/activity?limit=5`)).text();
    expect(act).toContain(marker);
  });
});

describe("guard: no route hand-rolls a raw query limit again", () => {
  test("routes read ?limit only through pageLimit, the topics SafeInteger guard, or the verseMemory delegate", () => {
    const dir = join(import.meta.dir);
    const offenders: string[] = [];
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts") && !x.endsWith(".test.ts"))) {
      const src = readFileSync(join(dir, f), "utf8");
      if (!src.includes('query("limit")') && !src.includes("limitRaw")) continue;
      if (f === "topics.ts" || f === "verseMemory.ts") continue; // deliberate guards / delegate to world intLimit->pageLimit
      if (!src.includes("pageLimit(")) offenders.push(f);
      if (/Math\.min\(Math\.max\(Number\(|Math\.min\(Number\(c\.req\.query\("limit"\)/.test(src)) offenders.push(`${f}:raw-pattern`);
    }
    expect(offenders).toEqual([]);
  });
});
