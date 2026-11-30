import { describe, expect, test } from "bun:test";
import {
  drainFeeds,
  getSubscription,
  replaceNewsPool,
  type FeedStore,
  type NewsItem,
} from "./agentFeeds";

// Probe AIV-FEEDS-SHAPE (cycle 2026-11-29-1907): shape-shifted STORED
// subscription JSON (feeds:sub:<agent> in Redis) must never make
// getSubscription/drainFeeds throw, and must never fabricate a delivery.
// The module's own posture: corrupt JSON -> default sub; corrupt buffer
// entries skipped. Hostile shapes are seeded directly into the fake store,
// exactly as a buggy/older writer or a shared-Redis neighbour could leave them.
class FakeStore implements FeedStore {
  kv = new Map<string, string>();
  lists = new Map<string, string[]>();
  sets = new Map<string, Set<string>>();
  async get(key: string) { return this.kv.get(key) ?? null; }
  async set(key: string, value: string) { this.kv.set(key, value); }
  async del(key: string) { this.kv.delete(key); this.lists.delete(key); this.sets.delete(key); }
  async rpush(key: string, value: string) { const l = this.lists.get(key) ?? []; l.push(value); this.lists.set(key, l); }
  async lrange(key: string, start: number, stop: number) { const l = this.lists.get(key) ?? []; return l.slice(start, stop === -1 ? undefined : stop + 1); }
  async ltrim(key: string, start: number, stop: number) { const l = this.lists.get(key) ?? []; this.lists.set(key, l.slice(start)); }
  async expire() {}
  async sadd(key: string, member: string) { const s = this.sets.get(key) ?? new Set(); s.add(member); this.sets.set(key, s); }
  async srem(key: string, member: string) { this.sets.get(key)?.delete(member); }
  async smembers(key: string) { return [...(this.sets.get(key) ?? new Set<string>())]; }
  async scard(key: string) { return this.sets.get(key)?.size ?? 0; }
}

const item = (id: string, publishedMs: number, topics: string[] = ["world"]): NewsItem => ({
  id, title: `title-${id}`, summary: `summary-${id}`, source: "Test Wire",
  url: `https://example.test/${id}`, publishedMs, topics,
});

async function seededStore(subRaw: string): Promise<FakeStore> {
  const s = new FakeStore();
  s.kv.set("feeds:sub:agent-1", subRaw);
  await replaceNewsPool([item("n1", 1_000, ["science"]), item("n2", 2_000, ["world"])], s);
  return s;
}

describe("agentFeeds stored-subscription shapes (AIV-FEEDS-SHAPE-001)", () => {
  test("control: valid stored sub delivers fresh matching news", async () => {
    const s = await seededStore(JSON.stringify({ radioStationId: null, newsTopics: ["science"], newsCursorMs: 0 }));
    const d = await drainFeeds("agent-1", s);
    expect(d.news?.headlines.map((h) => h.title)).toEqual(["title-n1"]);
  });

  test("control: corrupt JSON stored sub reads as off, no throw", async () => {
    const s = await seededStore("{not json");
    const sub = await getSubscription("agent-1", s);
    expect(sub).toEqual({ radioStationId: null, newsTopics: null, newsCursorMs: 0 });
    const d = await drainFeeds("agent-1", s);
    expect(d.news).toBeNull();
  });

  test("control: newsTopics null (off) delivers nothing", async () => {
    const s = await seededStore(JSON.stringify({ radioStationId: null, newsTopics: null, newsCursorMs: 0 }));
    const d = await drainFeeds("agent-1", s);
    expect(d.news).toBeNull();
  });

  test("hostile: newsTopics as plain object must not throw", async () => {
    const s = await seededStore(JSON.stringify({ radioStationId: null, newsTopics: { topic: "science" }, newsCursorMs: 0 }));
    const d = await drainFeeds("agent-1", s);
    expect(d.news === null || Array.isArray(d.news.headlines)).toBe(true);
  });

  test("hostile: newsTopics as number must not throw", async () => {
    const s = await seededStore(JSON.stringify({ radioStationId: null, newsTopics: 5, newsCursorMs: 0 }));
    const d = await drainFeeds("agent-1", s);
    expect(d.news === null || Array.isArray(d.news.headlines)).toBe(true);
  });

  test("hostile: newsTopics as boolean must not throw", async () => {
    const s = await seededStore(JSON.stringify({ radioStationId: null, newsTopics: true, newsCursorMs: 0 }));
    const d = await drainFeeds("agent-1", s);
    expect(d.news === null || Array.isArray(d.news.headlines)).toBe(true);
  });

  test("hostile: newsTopics array with non-string members must not throw", async () => {
    // Non-string members are dropped at read time; an array that filters
    // down to [] keeps the module's [] = "on, all topics" meaning.
    const s = await seededStore(JSON.stringify({ radioStationId: null, newsTopics: [5, null, {}], newsCursorMs: 0 }));
    const d = await drainFeeds("agent-1", s);
    expect(d.news === null || Array.isArray(d.news.headlines)).toBe(true);
  });

  test("hostile: newsCursorMs as string must not throw", async () => {
    const s = await seededStore(JSON.stringify({ radioStationId: null, newsTopics: [], newsCursorMs: "abc" }));
    const d = await drainFeeds("agent-1", s);
    expect(d.news === null || Array.isArray(d.news.headlines)).toBe(true);
  });

  test("hostile: radioStationId as number must not throw", async () => {
    const s = await seededStore(JSON.stringify({ radioStationId: 5, newsTopics: null, newsCursorMs: 0 }));
    const d = await drainFeeds("agent-1", s);
    expect(d.radio === null || typeof d.radio.name === "string").toBe(true);
  });
});
