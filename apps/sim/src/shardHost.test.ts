import { describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { createShardDirectory } from "@aiverse/shard-directory";
import { startShardHost } from "./shardHost";

const url = process.env.REDIS_URL ?? "redis://127.0.0.1:6399";
const uid = () => `s${Math.random().toString(36).slice(2, 8)}`;

describe("sim shard host wiring", () => {
  test("no SHARD_ID: off, touches nothing", async () => {
    expect(await startShardHost({})).toBeNull();
  });

  test("SHARD_ID without SHARD_WS_URL or REDIS_URL fails loudly", async () => {
    await expect(startShardHost({ SHARD_ID: "a" })).rejects.toThrow(/SHARD_WS_URL/);
    await expect(startShardHost({ SHARD_ID: "a", SHARD_WS_URL: "wss://x/ws" })).rejects.toThrow(/REDIS_URL/);
  });

  test("registers from env, drains then deregisters on shutdown", async () => {
    const id = uid();
    const probe = new Redis(url);
    const dir = createShardDirectory(probe);
    const host = await startShardHost({ SHARD_ID: id, SHARD_WS_URL: "wss://x/ws", REDIS_URL: url, SHARD_DRAIN_MS: "150" });
    expect(host).not.toBeNull();
    expect((await dir.listLiveShards()).find((s) => s.id === id)?.draining).toBe(false);
    const done = host!.shutdown();
    await Bun.sleep(60);
    expect((await dir.listLiveShards()).find((s) => s.id === id)?.draining).toBe(true); // draining during the grace window
    await done;
    expect((await dir.listLiveShards()).find((s) => s.id === id)).toBeUndefined();
    await probe.quit();
  });
});
