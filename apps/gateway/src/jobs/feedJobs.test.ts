import { describe, expect, test } from "bun:test";
import { pollNewsOnce } from "./feedJobs";
import type { NewsItem } from "../world/agentFeeds";

const rss = `<rss><channel><item><title>Fresh headline</title><link>https://example.com/a</link></item></channel></rss>`;
const fetchImpl = (async () => new Response(rss, { status: 200 })) as unknown as typeof fetch;

describe("news poll", () => {
  test("a failed pool read keeps the stored pool: nothing is replaced and the error reaches the scheduler", async () => {
    let replaced: NewsItem[] | null = null;
    const run = pollNewsOnce({
      fetchImpl,
      read: async () => { throw new Error("redis down"); },
      replace: async (items) => { replaced = items; },
    });
    await expect(run).rejects.toThrow("redis down");
    expect(replaced).toBeNull();
  });

  test("a good read merges fresh items in front of the stored ones", async () => {
    const stored = { title: "Old headline" } as unknown as NewsItem;
    let replaced: NewsItem[] = [];
    await pollNewsOnce({ fetchImpl, read: async () => [stored], replace: async (items) => { replaced = items; } });
    expect(replaced.at(-1)).toBe(stored);
    expect(replaced.length).toBeGreaterThan(1);
  });
});
